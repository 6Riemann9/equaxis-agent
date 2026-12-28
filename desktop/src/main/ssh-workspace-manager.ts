import fs from "node:fs";
import path from "node:path";
import { sanitizeSshRedacted, validateSshConfigPath, validateSshHostAlias } from "#protocol/ssh-core";
import type {
  SshWorkspaceBootstrapProbe,
  SshWorkspaceConnectParams,
  SshWorkspaceListFilesParams,
  SshWorkspaceListFilesResult,
  SshWorkspacePtyMeta,
  SshWorkspaceState,
  SshWorkspaceStatus,
  SshWorkspaceTransitionRecord
} from "../shared/protocol.js";
import { defaultSshConfigPath } from "./extras/ssh-config.js";
import {
  DEFAULT_BASE_RECONNECT_DELAY_MS,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_MAX_RECONNECT_DELAY_MS,
  DEFAULT_REMOTE_TUNNEL_SPECS,
  abortableSleep,
  buildPtySyncMetaFromProbe,
  buildWorkspaceBootstrapScript,
  closeAllTunnelHandles,
  createDefaultSshTransport,
  createEmptyPtyMeta,
  listRemoteWorkspaceFiles,
  openWorkspaceTunnels,
  parseWorkspaceBootstrapOutput,
  probeWorkspaceTunnels,
  resolveSshConnectTarget,
  type ActiveTunnelEntry,
  type SshWorkspaceTransport
} from "./ssh-workspace-helpers.js";

export type { SshExecOutput, SshTunnelProcessHandle, SshWorkspaceTransport } from "./ssh-workspace-helpers.js";
export {
  DEFAULT_BASE_RECONNECT_DELAY_MS,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_MAX_RECONNECT_DELAY_MS,
  DEFAULT_REMOTE_TUNNEL_SPECS
};

const MAX_TRANSITION_HISTORY = 24;

export interface SshWorkspaceManagerOptions {
  sshConfigFile?: string;
  transport?: SshWorkspaceTransport;
  sshPath?: string;
  repoRoot?: string;
  maxReconnectAttempts?: number;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  connectTimeoutSec?: number;
  execTimeoutMs?: number;
  healthTimeoutMs?: number;
  tunnelReadyMaxAttempts?: number;
  tunnelReadyIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * M18-4 统一 SSH 远端工作区生命周期管理器：
 * 管理 disconnected -> connecting -> tunneling -> bootstrapping -> connected | degraded_no_native | reconnecting | error
 * 状态流转、loopback 隧道健康检测、有界指数退避重连、远端目录浏览与远端 PTY 同步元信息。
 */
export class SshWorkspaceManager {
  private readonly sshConfigFile: string;
  private readonly hasExplicitConfigFile: boolean;
  private readonly isDefaultConfigFile: boolean;
  private readonly transport: SshWorkspaceTransport;
  private readonly maxReconnectAttempts: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly defaultConnectTimeoutSec: number;
  private readonly execTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly tunnelReadyMaxAttempts: number;
  private readonly tunnelReadyIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  private state: SshWorkspaceState = "disconnected";
  private host: string | null = null;
  private user: string | null = null;
  private port: number | null = null;
  private remoteDir: string | null = null;
  private connectedAt: string | null = null;
  private updatedAt: string;
  private lastHealthCheckAt: string | null = null;
  private tunnelHealthy = false;
  private bootstrap: SshWorkspaceBootstrapProbe | null = null;
  private ptySync: SshWorkspacePtyMeta = createEmptyPtyMeta();
  private reconnectAttempts = 0;
  private nextReconnectDelayMs: number | null = null;
  private autoReconnect = true;
  private degradedReason: string | null = null;
  private diagnosticHint: string | null = null;
  private lastError: string | null = null;
  private transitionHistory: SshWorkspaceTransitionRecord[] = [];
  private activeTunnels = new Map<string, ActiveTunnelEntry>();
  private lastConnectParams: SshWorkspaceConnectParams | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepAbort: AbortController | null = null;
  private operationEpoch = 0;

  constructor(options: SshWorkspaceManagerOptions = {}) {
    const defaultCfg = defaultSshConfigPath();
    const explicitCfg = validateSshConfigPath(options.sshConfigFile);
    this.sshConfigFile = explicitCfg ?? defaultCfg;
    this.hasExplicitConfigFile = explicitCfg !== undefined;
    this.isDefaultConfigFile =
      process.platform === "win32"
        ? path.resolve(this.sshConfigFile).toLowerCase() === path.resolve(defaultCfg).toLowerCase()
        : path.resolve(this.sshConfigFile) === path.resolve(defaultCfg);
    this.transport =
      options.transport ??
      createDefaultSshTransport({
        sshPath: options.sshPath,
        resolveSshConfigFile: () => this.resolveForwardConfigFile(),
        repoRoot: options.repoRoot
      });
    this.maxReconnectAttempts = Math.max(1, options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);
    this.baseReconnectDelayMs = Math.max(0, options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_DELAY_MS);
    this.maxReconnectDelayMs = Math.max(
      this.baseReconnectDelayMs,
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS
    );
    this.defaultConnectTimeoutSec = options.connectTimeoutSec ?? 15;
    this.execTimeoutMs = options.execTimeoutMs ?? 20_000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 1500;
    this.tunnelReadyMaxAttempts = Math.max(1, options.tunnelReadyMaxAttempts ?? 5);
    this.tunnelReadyIntervalMs = Math.max(0, options.tunnelReadyIntervalMs ?? 120);
    this.nowMs = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? abortableSleep;
    this.updatedAt = this.nowIso();
  }

  private resolveForwardConfigFile(): string | undefined {
    if (!this.hasExplicitConfigFile) return undefined;
    // 自定义配置路径始终透传 -F（缺失时 fail-closed）；默认路径按调用时存在性动态判定以兼容延迟创建与 Windows USERPROFILE 隔离
    if (!this.isDefaultConfigFile || fs.existsSync(this.sshConfigFile)) {
      return this.sshConfigFile;
    }
    return undefined;
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private clearReconnectTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sleepAbort) {
      this.sleepAbort.abort();
      this.sleepAbort = null;
    }
  }

  private transitionTo(next: SshWorkspaceState, reason?: string): void {
    const prev = this.state;
    const at = this.nowIso();
    this.state = next;
    this.updatedAt = at;
    this.transitionHistory.push({ from: prev, to: next, at, ...(reason ? { reason } : {}) });
    if (this.transitionHistory.length > MAX_TRANSITION_HISTORY) {
      this.transitionHistory = this.transitionHistory.slice(-MAX_TRANSITION_HISTORY);
    }
  }

  private computeBackoffDelayMs(attempt: number): number {
    if (attempt <= 0) return this.baseReconnectDelayMs;
    return Math.min(this.maxReconnectDelayMs, this.baseReconnectDelayMs * 2 ** (attempt - 1));
  }

  private async closeAllTunnels(): Promise<void> {
    const entries = [...this.activeTunnels.values()];
    this.activeTunnels.clear();
    await closeAllTunnelHandles(entries, this.transport);
    this.tunnelHealthy = false;
  }

  private getStatusSnapshot(): SshWorkspaceStatus {
    return sanitizeSshRedacted({
      state: this.state,
      host: this.host,
      user: this.user,
      port: this.port,
      remoteDir: this.remoteDir,
      connectedAt: this.connectedAt,
      updatedAt: this.updatedAt,
      lastHealthCheckAt: this.lastHealthCheckAt,
      tunnelHealthy: this.tunnelHealthy,
      tunnels: [...this.activeTunnels.values()].map((entry) => ({ ...entry.status })),
      bootstrap: this.bootstrap ? { ...this.bootstrap } : null,
      ptySync: { ...this.ptySync },
      reconnectAttempts: this.reconnectAttempts,
      maxReconnectAttempts: this.maxReconnectAttempts,
      nextReconnectDelayMs: this.nextReconnectDelayMs,
      autoReconnect: this.autoReconnect,
      degradedReason: this.degradedReason,
      diagnosticHint: this.diagnosticHint,
      lastError: this.lastError,
      transitionHistory: this.transitionHistory.map((item) => ({ ...item }))
    });
  }

  async getStatus(params?: { checkHealth?: boolean }): Promise<SshWorkspaceStatus> {
    if (
      params?.checkHealth &&
      (this.state === "connected" || this.state === "degraded_no_native")
    ) {
      return await this.checkTunnelHealth();
    }
    return this.getStatusSnapshot();
  }

  async connect(params: SshWorkspaceConnectParams): Promise<SshWorkspaceStatus> {
    if (params?.mode === "reconnect") {
      return await this.reconnect({
        ...(params.host ? { host: params.host } : {}),
        resetAttempts: true,
        immediate: true
      });
    }

    const target = resolveSshConnectTarget(this.sshConfigFile, params, this.defaultConnectTimeoutSec);
    this.clearReconnectTimers();
    const epoch = ++this.operationEpoch;
    await this.closeAllTunnels();

    this.host = target.host;
    this.user = target.user;
    this.port = target.port;
    this.remoteDir = target.remoteDir;
    this.autoReconnect = params.autoReconnect !== false;
    this.reconnectAttempts = 0;
    this.nextReconnectDelayMs = null;
    this.bootstrap = null;
    this.degradedReason = null;
    this.diagnosticHint = null;
    this.lastError = null;
    this.lastConnectParams = target.normalizedParams;
    return await this.executeConnectPipeline(target.normalizedParams, epoch);
  }

  private async executeConnectPipeline(
    params: SshWorkspaceConnectParams,
    epoch: number
  ): Promise<SshWorkspaceStatus> {
    const host = validateSshHostAlias(params.host);
    const connectTimeoutSec = params.connectTimeoutSec ?? this.defaultConnectTimeoutSec;

    try {
      this.transitionTo("connecting", "ssh_handshake");
      await this.transport.execSsh({
        host,
        user: params.user,
        port: params.port,
        connectTimeoutSec,
        remoteCommand: "printf '__EQX_SSH_OK__\\n'",
        timeoutMs: this.execTimeoutMs
      });
      if (this.operationEpoch !== epoch) return this.getStatusSnapshot();

      this.transitionTo("tunneling", "opening_loopback_tunnels");
      this.activeTunnels = await openWorkspaceTunnels({
        transport: this.transport,
        host,
        user: params.user,
        port: params.port,
        sshConfigFile: this.resolveForwardConfigFile(),
        connectTimeoutSec,
        defaultConnectTimeoutSec: this.defaultConnectTimeoutSec,
        ports: params.ports
      });
      if (this.operationEpoch !== epoch) {
        await this.closeAllTunnels();
        return this.getStatusSnapshot();
      }

      for (let probeIdx = 0; probeIdx < this.tunnelReadyMaxAttempts; probeIdx += 1) {
        await this.probeAllActiveTunnels();
        if (this.operationEpoch !== epoch) {
          await this.closeAllTunnels();
          return this.getStatusSnapshot();
        }
        if (this.tunnelHealthy) {
          break;
        }
        const hasAliveTunnel = [...this.activeTunnels.values()].some(
          (entry) => entry.status.status !== "closed"
        );
        if (!hasAliveTunnel || probeIdx + 1 >= this.tunnelReadyMaxAttempts) {
          break;
        }
        const probeAbort = new AbortController();
        this.sleepAbort = probeAbort;
        await this.sleepFn(this.tunnelReadyIntervalMs, probeAbort.signal);
        if (this.sleepAbort === probeAbort) this.sleepAbort = null;
        if (this.operationEpoch !== epoch) {
          await this.closeAllTunnels();
          return this.getStatusSnapshot();
        }
      }
      if (!this.tunnelHealthy) {
        throw new Error("SSH loopback tunnel health check failed during startup");
      }

      this.transitionTo("bootstrapping", "probing_remote_runtime");
      const bootOut = await this.transport.execSsh({
        host,
        user: params.user,
        port: params.port,
        connectTimeoutSec,
        remoteCommand: buildWorkspaceBootstrapScript({
          remoteDir: params.remoteDir ?? null,
          installMissing: Boolean(params.installMissing)
        }),
        timeoutMs: this.execTimeoutMs
      });
      if (this.operationEpoch !== epoch) {
        await this.closeAllTunnels();
        return this.getStatusSnapshot();
      }

      const parsedBoot = parseWorkspaceBootstrapOutput(bootOut.stdout);
      if (!parsedBoot.parsed) throw new Error("Unparseable remote bootstrap probe output");
      this.bootstrap = parsedBoot.probe;
      if (parsedBoot.remoteDir) this.remoteDir = parsedBoot.remoteDir;

      this.connectedAt = this.nowIso();
      this.reconnectAttempts = 0;
      this.nextReconnectDelayMs = null;
      this.lastError = null;
      this.ptySync = buildPtySyncMetaFromProbe({
        tunnels: this.activeTunnels.values(),
        nativeOk: parsedBoot.probe.nativeOk,
        remoteShell: parsedBoot.remoteShell,
        syncedAt: this.nowIso()
      });

      if (!parsedBoot.probe.nativeOk) {
        this.degradedReason = "missing_equaxis_native";
        this.diagnosticHint = parsedBoot.probe.diagnosticHint ?? "equaxis-native missing";
        this.transitionTo("degraded_no_native", "missing_equaxis_native");
        return this.getStatusSnapshot();
      }

      this.degradedReason = null;
      this.diagnosticHint = null;
      this.transitionTo("connected", "workspace_ready");
      return this.getStatusSnapshot();
    } catch (err) {
      if (this.operationEpoch !== epoch) return this.getStatusSnapshot();
      await this.closeAllTunnels();
      this.lastError = sanitizeSshRedacted(err instanceof Error ? err.message : String(err));
      this.diagnosticHint = `SSH workspace error: ${this.lastError}`;
      this.ptySync = createEmptyPtyMeta(this.nowIso());
      this.transitionTo("error", "connect_failed");
      return this.getStatusSnapshot();
    }
  }

  private async probeAllActiveTunnels(): Promise<void> {
    this.tunnelHealthy = await probeWorkspaceTunnels({
      entries: [...this.activeTunnels.values()],
      transport: this.transport,
      healthTimeoutMs: this.healthTimeoutMs
    });
    this.lastHealthCheckAt = this.nowIso();
  }

  async checkTunnelHealth(
    options: { autoTriggerReconnect?: boolean } = {}
  ): Promise<SshWorkspaceStatus> {
    await this.probeAllActiveTunnels();
    if (
      !this.tunnelHealthy &&
      (this.state === "connected" || this.state === "degraded_no_native")
    ) {
      const broken = [...this.activeTunnels.values()]
        .filter((item) => !item.status.healthy)
        .map((item) => `${item.status.channel}:${item.status.localPort}`)
        .join(", ");
      this.lastError = `Loopback tunnel unhealthy (${broken || "no_active_tunnels"})`;
      this.diagnosticHint = this.lastError;
      if (this.ptySync.available) {
        this.ptySync = { ...this.ptySync, transport: "ssh-exec", supportsResize: false };
      }
      if (this.autoReconnect && options.autoTriggerReconnect !== false) {
        this.scheduleAutoReconnect();
      }
    }
    return this.getStatusSnapshot();
  }

  private scheduleAutoReconnect(): void {
    if (this.reconnectTimer !== null || this.reconnectAttempts >= this.maxReconnectAttempts) return;
    const delayMs = this.computeBackoffDelayMs(this.reconnectAttempts + 1);
    this.nextReconnectDelayMs = delayMs;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect({ immediate: true });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async reconnect(
    options: { host?: string; resetAttempts?: boolean; immediate?: boolean } = {}
  ): Promise<SshWorkspaceStatus> {
    this.clearReconnectTimers();
    let baseParams = this.lastConnectParams;
    let switchedTarget: ReturnType<typeof resolveSshConnectTarget> | null = null;
    if (options.host) {
      const validatedHost = validateSshHostAlias(options.host);
      if (!baseParams || baseParams.host !== validatedHost) {
        // 跨主机切换重连时不得继承上一主机的 remoteDir，且仅在通过重连次数校验后才提交状态变更
        switchedTarget = resolveSshConnectTarget(
          this.sshConfigFile,
          {
            host: validatedHost,
            connectTimeoutSec: baseParams?.connectTimeoutSec,
            ports: baseParams?.ports,
            installMissing: baseParams?.installMissing,
            autoReconnect: this.autoReconnect
          },
          this.defaultConnectTimeoutSec
        );
        baseParams = switchedTarget.normalizedParams;
      }
    }
    if (!baseParams?.host) {
      this.lastError = "No SSH workspace target available for reconnect";
      this.diagnosticHint = this.lastError;
      this.transitionTo("error", "reconnect_missing_target");
      return this.getStatusSnapshot();
    }
    if (options.resetAttempts) this.reconnectAttempts = 0;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.lastError = `Max reconnect attempts (${this.maxReconnectAttempts}) reached`;
      this.diagnosticHint = this.lastError;
      this.nextReconnectDelayMs = null;
      this.transitionTo("error", "reconnect_exhausted");
      return this.getStatusSnapshot();
    }
    if (switchedTarget) {
      this.host = switchedTarget.host;
      this.user = switchedTarget.user;
      this.port = switchedTarget.port;
      this.remoteDir = switchedTarget.remoteDir;
      this.lastConnectParams = switchedTarget.normalizedParams;
    }

    const epoch = ++this.operationEpoch;
    this.reconnectAttempts += 1;
    const delayMs = options.immediate ? 0 : this.computeBackoffDelayMs(this.reconnectAttempts);
    this.nextReconnectDelayMs = delayMs;
    this.transitionTo("reconnecting", `attempt_${this.reconnectAttempts}`);

    const abort = new AbortController();
    this.sleepAbort = abort;
    await this.sleepFn(delayMs, abort.signal);
    if (this.sleepAbort === abort) this.sleepAbort = null;
    if (this.operationEpoch !== epoch || this.state === "disconnected") {
      return this.getStatusSnapshot();
    }

    await this.closeAllTunnels();
    const result = await this.executeConnectPipeline(baseParams, epoch);
    if (
      result.state === "error" &&
      this.reconnectAttempts < this.maxReconnectAttempts &&
      this.operationEpoch === epoch
    ) {
      if (this.autoReconnect) {
        this.scheduleAutoReconnect();
      } else {
        this.nextReconnectDelayMs = this.computeBackoffDelayMs(this.reconnectAttempts + 1);
      }
      return this.getStatusSnapshot();
    }
    return result;
  }

  async listRemoteFiles(
    params: SshWorkspaceListFilesParams = {}
  ): Promise<SshWorkspaceListFilesResult> {
    return await listRemoteWorkspaceFiles({
      params,
      state: this.state,
      currentHost: this.host,
      currentUser: this.user,
      currentPort: this.port,
      currentRemoteDir: this.remoteDir,
      nativeOk: Boolean(this.bootstrap?.nativeOk),
      tunnels: this.activeTunnels.values(),
      connectTimeoutSec: this.defaultConnectTimeoutSec,
      execTimeoutMs: this.execTimeoutMs,
      transport: this.transport
    });
  }

  async disconnect(params?: { reason?: string }): Promise<SshWorkspaceStatus> {
    this.clearReconnectTimers();
    this.operationEpoch += 1;
    await this.closeAllTunnels();
    this.connectedAt = null;
    this.nextReconnectDelayMs = null;
    this.degradedReason = null;
    this.diagnosticHint = null;
    this.lastError = null;
    this.ptySync = createEmptyPtyMeta(this.nowIso());
    this.transitionTo("disconnected", params?.reason ?? "user_disconnected");
    return this.getStatusSnapshot();
  }

  async dispose(): Promise<void> {
    await this.disconnect({ reason: "runtime_disposed" });
  }
}
