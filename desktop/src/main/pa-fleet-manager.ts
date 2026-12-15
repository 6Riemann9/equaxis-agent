import os from "node:os";
import { WebSocket } from "ws";
import type {
  AgentStreamEvent,
  PaAuthorizedDevice,
  PaDesktopConfig,
  PaDesktopConfigUpdateInput,
  PaDispatchAckEvent,
  PaDispatchStatusResult,
  PaEventPayload,
  PaFleetState,
  PaLocalStatus,
  PaNodeProject,
  PaNodeSummary,
  PaOfflineQueueItem,
  PaPairingTicket,
  PaPendingPairRequest,
  PaRemoteControlInput,
  PaRemoteControlResult,
  PaRemoteDiffFileResult,
  PaRemoteDiffOverview,
  PaRemoteDispatchResult,
  PaRemoteHistoryResult,
  PaRemoteModelsResult,
  PaRemoteResolveApprovalInput,
  PaRemoteSessionSummary,
  PaResumeSessionResult,
  PaStateSnapshot,
  PaStreamEvent,
  PaTurnBoundEvent,
  PermissionMode
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  buildLocalPaStatusHelper,
  collectLocalProjectsHelper,
  readFullPaConfigHelper,
  readPaDesktopSettingsFile,
  writePaDesktopSettingsFile
} from "./pa-fleet/config-helpers.js";
import { DesktopPrewarmManager } from "./pa-fleet/desktop-prewarm.js";
import { DispatchDedupLedger, SessionStreamRingBuffer } from "./pa-fleet/dispatch-dedup.js";
import { PaRtcBridge } from "./pa-fleet/rtc-bridge.js";
import {
  approvePairingHttp,
  createPairingTicketHttp,
  executeNodePairClaim,
  listAuthorizedDevicesHttp,
  rejectPairingHttp,
  revokeAuthorizedDeviceHttp
} from "./pa-fleet/pairing.js";
import {
  type NodeDownlinkContext,
  buildNodeSnapshotData,
  executeNodeDownlinkCommand
} from "./pa-fleet/node-downlink.js";
import {
  handleClientCmdResultOp,
  rejectAllPendingCommandsOp,
  remoteAbortOp,
  remoteDispatchOp,
  remoteDispatchStatusOp,
  remoteGetDiffFileOp,
  remoteGetDiffOp,
  remoteGetModelsOp,
  remoteListFilesOp,
  remoteListSessionsOp,
  remoteOfflineActionOp,
  remoteReadFileOp,
  remoteReadHistoryOp,
  remoteResolveApprovalOp,
  remoteResumeSessionOp,
  remoteSetControlOp,
  resolveMatchingOfflineWaitersOp,
  sendRemoteCommandOp
} from "./pa-fleet/remote-ops.js";
import {
  COALESCE_FLUSH_MS,
  CONNECT_WAIT_TIMEOUT_MS,
  INDEX_SYNC_DEBOUNCE_MS,
  LIFECYCLE_EVENT_DEBOUNCE_MS,
  MAX_CMD_RESULT_BYTES,
  type OfflineWaiterEntry,
  PING_INTERVAL_MS,
  type PaDesktopSettingsFile,
  type PaFleetManagerOptions,
  type PaFleetRuntimeHost,
  type PaRawNodeConfig,
  type PaRelayConfigModule,
  type PaRelayProtocolModule,
  type PendingCommandEntry,
  REMOTE_CMD_TIMEOUT_MS,
  SNAPSHOT_INTERVAL_MS,
  buildClientWsUrl,
  buildEffectivePaEnv,
  maskToken,
  normalizeRelayHttpUrl,
  normalizeWsMessageData,
  sanitizeErrorText,
  scrubValueSecrets
} from "./pa-fleet/shared.js";

export type { PaFleetManagerOptions, PaFleetRuntimeHost };

/**
 * 桌面端 PA 多机指挥中心双向引擎：
 * - Node Uplink (`/ws/node`)：直连同进程 `DesktopRuntime` 实时推送状态快照与 80ms 流式事件，
 *   并执行手机/远端下发的派单、历史读取、控制切换、Diff 审查与 HMAC 验签审批。
 * - Fleet Client (`/ws/client`)：订阅 Relay 舰队快照与流式事件并转发给桌面渲染层，
 *   支持向任意在线或离线节点发起强类型 RPC 调度。
 */
export class PaFleetManager {
  private readonly host: PaFleetRuntimeHost;
  private readonly repoRoot: string;
  private readonly paHomeDir?: string;
  private readonly piAgentHomeDir?: string;
  private readonly hubVersion: string;
  private readonly snapshotIntervalMs: number;
  private readonly coalesceMs: number;
  private readonly remoteCommandTimeoutMs: number;
  private readonly wsFactory?: (url: string) => WebSocket;

  private configModPromise: Promise<PaRelayConfigModule> | null = null;
  private protocolModPromise: Promise<PaRelayProtocolModule> | null = null;

  private readonly eventListeners = new Set<(event: PaEventPayload) => void>();
  private readonly pendingCommands = new Map<string, PendingCommandEntry>();
  private readonly offlineWaiters = new Set<OfflineWaiterEntry>();
  private readonly knownSessionIds = new Set<string>();

  private nodeWs: WebSocket | null = null;
  private clientWs: WebSocket | null = null;
  private nodeConnected = false;
  private nodeConnecting = false;
  private nodeStopped = true;
  private nodeLastError: string | null = null;
  private nodeRetryDelayMs = 500;
  private nodeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setInterval> | null = null;
  private nodePingTimer: ReturnType<typeof setInterval> | null = null;
  private lastSnapshotDigest = "";
  private lastSnapshotAt: string | null = null;
  private coalescer: ReturnType<PaRelayProtocolModule["createEventCoalescer"]> | null = null;

  private clientConnected = false;
  private clientConnecting = false;
  private clientStopped = true;
  private clientLastError: string | null = null;
  private clientRetryDelayMs = 500;
  private clientReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private clientPingTimer: ReturnType<typeof setInterval> | null = null;

  private fleetState: PaFleetState = {
    connected: false,
    connecting: false,
    relayUrl: "",
    lastError: null,
    nodes: [],
    offlineQueue: []
  };

  private activeNodeId = "";
  private activeNodeName = "";
  private activeRelayUrl = "";
  private activeToken = "";
  private activeDeviceId = "";
  private activeApprovalSecret = "";
  private cachedProjectsCount = 0;

  private readonly dispatchDedup = new DispatchDedupLedger();
  private readonly streamRingBuffer = new SessionStreamRingBuffer();
  private readonly desktopPrewarm: DesktopPrewarmManager;
  private readonly rtcBridge = new PaRtcBridge();
  private activeRtcDirectEnabled = true;
  private readonly pairClaimControllers = new Set<AbortController>();

  private unsubAgentEvents: () => void = () => {};
  private unsubSessionIndex: () => void = () => {};
  private indexSyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lifecycleSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingLifecycleSessionId: string | undefined;
  private nodeConnectEpoch = 0;
  private clientConnectEpoch = 0;
  private disposed = false;

  constructor(options: PaFleetManagerOptions) {
    this.host = options.host;
    this.repoRoot = options.repoRoot ?? options.host.repoRoot ?? resolveRepoRoot();
    this.paHomeDir = options.paHomeDir ?? options.host.paHomeDir;
    this.piAgentHomeDir = options.piAgentHomeDir ?? options.host.piAgentHomeDir;
    this.hubVersion = options.hubVersion ?? "1.5.0";
    this.snapshotIntervalMs = options.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS;
    this.coalesceMs = options.coalesceMs ?? COALESCE_FLUSH_MS;
    this.remoteCommandTimeoutMs = options.remoteCommandTimeoutMs ?? REMOTE_CMD_TIMEOUT_MS;
    this.wsFactory = options.wsFactory;
    this.desktopPrewarm = new DesktopPrewarmManager({
      host: this.host,
      onStatusChange: () => {
        void this.pushSnapshotNow();
      }
    });

    this.unsubAgentEvents = this.host.onAgentEvent((event) => {
      this.handleLocalAgentEvent(event);
    });
    if (typeof this.host.onSessionIndexSynced === "function") {
      this.unsubSessionIndex = this.host.onSessionIndexSynced(() => {
        this.scheduleIndexSyncedNotice();
      });
    }
  }

  onEvent(listener: (event: PaEventPayload) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(payload: PaEventPayload): void {
    if (this.disposed) return;
    for (const listener of [...this.eventListeners]) {
      try {
        listener(payload);
      } catch (err) {
        console.warn("[pa-fleet] event listener failed:", sanitizeErrorText(err, this.activeToken));
      }
    }
  }

  private async loadConfigModule(): Promise<PaRelayConfigModule> {
    if (!this.configModPromise) {
      this.configModPromise = importRepoModule<PaRelayConfigModule>(
        "src/pa-relay/config.mjs",
        this.repoRoot
      );
    }
    return await this.configModPromise;
  }

  private async loadProtocolModule(): Promise<PaRelayProtocolModule> {
    if (!this.protocolModPromise) {
      this.protocolModPromise = importRepoModule<PaRelayProtocolModule>(
        "src/pa-relay/protocol.mjs",
        this.repoRoot
      );
    }
    return await this.protocolModPromise;
  }

  private buildEffectiveEnv(): NodeJS.ProcessEnv {
    return buildEffectivePaEnv(this.paHomeDir, this.piAgentHomeDir);
  }

  private readPaDesktopSettings(configMod: PaRelayConfigModule): PaDesktopSettingsFile {
    return readPaDesktopSettingsFile(configMod, this.buildEffectiveEnv());
  }

  private writePaDesktopSettings(
    configMod: PaRelayConfigModule,
    patch: Partial<Pick<PaDesktopSettingsFile, "autoConnectNode" | "autoConnectClient" | "rtcDirectEnabled">>
  ): PaDesktopSettingsFile {
    return writePaDesktopSettingsFile(configMod, this.buildEffectiveEnv(), patch);
  }

  private async collectLocalProjects(
    configMod: PaRelayConfigModule,
    extraProjects: unknown[] = []
  ): Promise<PaNodeProject[]> {
    return collectLocalProjectsHelper(this.host, configMod, this.buildEffectiveEnv(), extraProjects);
  }

  private async readFullConfig(): Promise<{
    configMod: PaRelayConfigModule;
    rawNode: PaRawNodeConfig | null;
    desktop: PaDesktopSettingsFile;
    publicConfig: PaDesktopConfig;
    mobileUrl: string | null;
    joinCommand: string | null;
  }> {
    const configMod = await this.loadConfigModule();
    const res = await readFullPaConfigHelper({
      host: this.host,
      configMod,
      env: this.buildEffectiveEnv()
    });
    this.cachedProjectsCount = res.publicConfig.projects.length;
    this.activeNodeId = res.publicConfig.nodeId;
    this.activeNodeName = res.publicConfig.nodeName;
    this.activeRelayUrl = res.publicConfig.relayUrl;
    this.activeToken = typeof res.rawNode?.token === "string" ? res.rawNode.token.trim() : "";
    this.activeDeviceId = res.activeDeviceId;
    this.activeApprovalSecret = res.activeApprovalSecret;
    this.activeRtcDirectEnabled = res.desktop.rtcDirectEnabled !== false;
    return {
      configMod,
      rawNode: res.rawNode,
      desktop: res.desktop,
      publicConfig: res.publicConfig,
      mobileUrl: res.mobileUrl,
      joinCommand: res.joinCommand
    };
  }

  private buildLocalStatus(publicConfig: PaDesktopConfig): PaLocalStatus {
    return buildLocalPaStatusHelper({
      publicConfig,
      fleetState: this.fleetState,
      nodeConnected: this.nodeConnected,
      nodeConnecting: this.nodeConnecting,
      nodeLastError: this.nodeLastError,
      clientConnected: this.clientConnected,
      clientConnecting: this.clientConnecting,
      clientLastError: this.clientLastError,
      cachedProjectsCount: this.cachedProjectsCount,
      lastSnapshotAt: this.lastSnapshotAt
    });
  }

  private getFleetStateSnapshot(): PaFleetState {
    return {
      ...this.fleetState,
      connected: this.clientConnected,
      connecting: this.clientConnecting,
      relayUrl: this.activeRelayUrl,
      lastError: this.clientLastError
    };
  }

  async getState(): Promise<PaStateSnapshot> {
    const { publicConfig, mobileUrl, joinCommand } = await this.readFullConfig();
    return {
      config: publicConfig,
      localStatus: this.buildLocalStatus(publicConfig),
      fleet: this.getFleetStateSnapshot(),
      mobileUrl,
      joinCommand
    };
  }

  private async emitStateChanged(): Promise<PaStateSnapshot> {
    const state = await this.getState();
    this.emitEvent({ type: "state_changed", state });
    return state;
  }

  async autoStartIfConfigured(): Promise<void> {
    if (this.disposed) return;
    try {
      const { rawNode, desktop } = await this.readFullConfig();
      if (!rawNode?.relayUrl || !rawNode?.token) return;
      if (desktop.autoConnectNode) {
        void this.startNodeConnection(rawNode).catch((err) => {
          this.nodeLastError = sanitizeErrorText(err, rawNode.token);
        });
      }
      if (desktop.autoConnectClient) {
        void this.startClientConnection(rawNode.relayUrl, rawNode.token).catch((err) => {
          this.clientLastError = sanitizeErrorText(err, rawNode.token);
        });
      }
    } catch (err) {
      console.warn("[pa-fleet] autoStart skipped:", sanitizeErrorText(err, this.activeToken));
    }
  }

  async updateConfig(params: PaDesktopConfigUpdateInput): Promise<PaStateSnapshot> {
    const { configMod, rawNode } = await this.readFullConfig();
    const env = this.buildEffectiveEnv();

    const nextRelay =
      params.relayUrl !== undefined
        ? normalizeRelayHttpUrl(String(params.relayUrl))
        : (rawNode?.relayUrl ?? "");
    const nextToken =
      params.token !== undefined && String(params.token).trim() !== ""
        ? String(params.token).trim()
        : (rawNode?.token ?? "");
    const nextNodeId =
      params.nodeId !== undefined && String(params.nodeId).trim() !== ""
        ? String(params.nodeId).trim()
        : (rawNode?.nodeId ?? "");
    const nextNodeName =
      params.nodeName !== undefined && String(params.nodeName).trim() !== ""
        ? String(params.nodeName).trim()
        : (rawNode?.nodeName || os.hostname() || "Equaxis Node");
    const nextProjects =
      Array.isArray(params.projects) && params.projects.length > 0
        ? params.projects
        : await this.collectLocalProjects(configMod, rawNode?.projects ?? []);

    const nextDeviceId =
      params.deviceId !== undefined && String(params.deviceId).trim() !== ""
        ? String(params.deviceId).trim()
        : (rawNode?.deviceId ?? "");
    const saved = configMod.writePaNodeConfig(
      {
        nodeId: nextNodeId,
        nodeName: nextNodeName,
        relayUrl: nextRelay,
        token: nextToken,
        ...(nextDeviceId ? { deviceId: nextDeviceId } : {}),
        ...(rawNode?.approvalSecret ? { approvalSecret: rawNode.approvalSecret } : {}),
        projects: nextProjects
      },
      env
    );

    const desktopPatch: Partial<
      Pick<PaDesktopSettingsFile, "autoConnectNode" | "autoConnectClient" | "rtcDirectEnabled">
    > = {};
    if (params.autoConnectNode !== undefined) desktopPatch.autoConnectNode = Boolean(params.autoConnectNode);
    if (params.autoConnectClient !== undefined) {
      desktopPatch.autoConnectClient = Boolean(params.autoConnectClient);
    }
    if (params.rtcDirectEnabled !== undefined) {
      desktopPatch.rtcDirectEnabled = Boolean(params.rtcDirectEnabled);
    }
    const desktop = this.writePaDesktopSettings(configMod, desktopPatch);

    this.activeNodeId = saved.config.nodeId;
    this.activeNodeName = saved.config.nodeName;
    this.activeRelayUrl = saved.config.relayUrl;
    this.activeToken = saved.config.token;
    this.activeDeviceId = saved.config.deviceId ?? "";
    this.activeApprovalSecret = saved.config.approvalSecret ?? "";
    this.activeRtcDirectEnabled = desktop.rtcDirectEnabled !== false;
    if (!this.activeRtcDirectEnabled) {
      this.rtcBridge.closeAll("rtc_disabled", (p) => this.emitEvent(p));
    }

    if (params.reconnect !== false) {
      if (saved.config.relayUrl && saved.config.token) {
        if (desktop.autoConnectNode) this.launchBgConnect("node", () => this.startNodeConnection(saved.config), saved.config.token);
        else await this.disconnectNode({ disableAutoConnect: false });
        if (desktop.autoConnectClient) this.launchBgConnect("client", () => this.startClientConnection(saved.config.relayUrl, saved.config.token), saved.config.token);
        else await this.disconnectFleet({ disableAutoConnect: false });
      } else {
        await this.disconnectNode({ disableAutoConnect: false });
        await this.disconnectFleet({ disableAutoConnect: false });
      }
    }

    return await this.emitStateChanged();
  }

  private launchBgConnect(role: "node" | "client", runner: () => Promise<void>, token: string): void {
    if (role === "node") {
      this.nodeStopped = false; this.nodeConnected = false; this.nodeConnecting = true; this.nodeLastError = null;
    } else {
      this.clientStopped = false; this.clientConnected = false; this.clientConnecting = true; this.clientLastError = null;
      this.fleetState = { ...this.fleetState, connected: false, connecting: true, relayUrl: this.activeRelayUrl, lastError: null };
    }
    void runner().catch((err) => {
      if (role === "node") { this.nodeConnecting = false; this.nodeLastError = sanitizeErrorText(err, token); }
      else { this.clientConnecting = false; this.clientLastError = sanitizeErrorText(err, token); }
      void this.emitStateChanged();
    });
  }

  async connectNode(params?: {
    relayUrl?: string;
    token?: string;
    nodeName?: string;
    projects?: PaNodeProject[];
  }): Promise<PaStateSnapshot> {
    const configMod = await this.loadConfigModule();
    const existing = configMod.readPaNodeConfig(this.buildEffectiveEnv());
    const relayUrl =
      params?.relayUrl !== undefined
        ? normalizeRelayHttpUrl(String(params.relayUrl))
        : (existing?.relayUrl ?? "");
    const token =
      params?.token !== undefined && params.token.trim()
        ? params.token.trim()
        : (existing?.token ?? "");
    if (!relayUrl || !token) {
      throw new Error("PA Relay URL and Token are required to connect Node Uplink");
    }

    const projects = await this.collectLocalProjects(
      configMod,
      params?.projects ?? existing?.projects ?? []
    );
    const saved = configMod.writePaNodeConfig(
      {
        nodeId: existing?.nodeId,
        nodeName: params?.nodeName?.trim() || existing?.nodeName || os.hostname() || "Equaxis Node",
        relayUrl,
        token,
        ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
        ...(existing?.approvalSecret ? { approvalSecret: existing.approvalSecret } : {}),
        projects
      },
      this.buildEffectiveEnv()
    );
    this.writePaDesktopSettings(configMod, { autoConnectNode: true });
    await this.startNodeConnection(saved.config);
    return await this.emitStateChanged();
  }

  async disconnectNode(params?: { disableAutoConnect?: boolean }): Promise<PaStateSnapshot> {
    this.nodeConnectEpoch += 1;
    this.nodeStopped = true;
    this.nodeConnecting = false;
    this.nodeConnected = false;
    if (this.nodeReconnectTimer) {
      clearTimeout(this.nodeReconnectTimer);
      this.nodeReconnectTimer = null;
    }
    this.clearNodeTimers();
    this.coalescer?.dispose();
    this.coalescer = null;
    const ws = this.nodeWs;
    this.nodeWs = null;
    if (ws) {
      try {
        ws.close(1000, "Node disconnected");
      } catch {
        // catch-ok: ignore ws.close error during intentional disconnect
      }
    }
    if (params?.disableAutoConnect !== false) {
      const configMod = await this.loadConfigModule();
      this.writePaDesktopSettings(configMod, { autoConnectNode: false });
    }
    this.desktopPrewarm.clear();
    this.rtcBridge.closeAll("node_disconnected", (p) => this.emitEvent(p));
    return await this.emitStateChanged();
  }

  async connectFleet(params?: { relayUrl?: string; token?: string }): Promise<PaStateSnapshot> {
    const configMod = await this.loadConfigModule();
    const existing = configMod.readPaNodeConfig(this.buildEffectiveEnv());
    const relayUrl =
      params?.relayUrl !== undefined
        ? normalizeRelayHttpUrl(String(params.relayUrl))
        : (existing?.relayUrl ?? "");
    const token =
      params?.token !== undefined && params.token.trim()
        ? params.token.trim()
        : (existing?.token ?? "");
    if (!relayUrl || !token) {
      throw new Error("PA Relay URL and Token are required to connect Fleet Client");
    }
    if (params?.relayUrl !== undefined || params?.token !== undefined) {
      const projects = await this.collectLocalProjects(configMod, existing?.projects ?? []);
      configMod.writePaNodeConfig(
        {
          nodeId: existing?.nodeId,
          nodeName: existing?.nodeName || os.hostname() || "Equaxis Node",
          relayUrl,
          token,
          ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
          ...(existing?.approvalSecret ? { approvalSecret: existing.approvalSecret } : {}),
          projects
        },
        this.buildEffectiveEnv()
      );
    }
    this.writePaDesktopSettings(configMod, { autoConnectClient: true });
    await this.startClientConnection(relayUrl, token);
    return await this.emitStateChanged();
  }

  async disconnectFleet(params?: { disableAutoConnect?: boolean }): Promise<PaStateSnapshot> {
    this.clientConnectEpoch += 1;
    this.clientStopped = true;
    this.clientConnecting = false;
    this.clientConnected = false;
    if (this.clientReconnectTimer) {
      clearTimeout(this.clientReconnectTimer);
      this.clientReconnectTimer = null;
    }
    this.clearClientTimers();
    const ws = this.clientWs;
    this.clientWs = null;
    if (ws) {
      try {
        ws.close(1000, "Fleet client disconnected");
      } catch {
        // catch-ok: ignore ws.close error during intentional disconnect
      }
    }
    this.rejectAllPendingCommands(new Error("PA Fleet client disconnected"));
    this.fleetState = {
      ...this.fleetState,
      connected: false,
      connecting: false
    };
    if (params?.disableAutoConnect !== false) {
      const configMod = await this.loadConfigModule();
      this.writePaDesktopSettings(configMod, { autoConnectClient: false });
    }
    return await this.emitStateChanged();
  }

  private clearNodeTimers(): void {
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.nodePingTimer) {
      clearInterval(this.nodePingTimer);
      this.nodePingTimer = null;
    }
  }

  private clearClientTimers(): void {
    if (this.clientPingTimer) {
      clearInterval(this.clientPingTimer);
      this.clientPingTimer = null;
    }
  }

  private createWebSocket(url: string): WebSocket {
    if (this.wsFactory) return this.wsFactory(url);
    return new WebSocket(url, { handshakeTimeout: CONNECT_WAIT_TIMEOUT_MS });
  }

  private sendNodeFrame(frame: Record<string, unknown>): boolean {
    if (!this.nodeWs || this.nodeWs.readyState !== WebSocket.OPEN) return false;
    try {
      const json = JSON.stringify(frame);
      if (
        frame.type === "cmd_result" &&
        Buffer.byteLength(json, "utf8") > MAX_CMD_RESULT_BYTES
      ) {
        const oversized = JSON.stringify({
          type: "cmd_result",
          nodeId: frame.nodeId,
          cmdId: frame.cmdId,
          action: frame.action,
          ...(frame.requestClientId !== undefined
            ? { requestClientId: frame.requestClientId }
            : {}),
          ok: false,
          error: "Command result exceeded 512 KiB transport limit"
        });
        this.nodeWs.send(oversized);
        return true;
      }
      this.nodeWs.send(json);
      return true;
    } catch {
      // catch-ok: WebSocket send errors are handled by reconnect on close
      return false;
    }
  }

  private sendClientFrame(frame: Record<string, unknown>): boolean {
    if (!this.clientWs || this.clientWs.readyState !== WebSocket.OPEN) return false;
    try {
      this.clientWs.send(JSON.stringify(frame));
      return true;
    } catch {
      // catch-ok: WebSocket send errors are handled by reconnect on close
      return false;
    }
  }

  private async startNodeConnection(config: PaRawNodeConfig): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.nodeConnectEpoch;
    const [configMod, protocolMod] = await Promise.all([
      this.loadConfigModule(),
      this.loadProtocolModule()
    ]);
    if (this.disposed || epoch !== this.nodeConnectEpoch) return;

    if (this.nodeReconnectTimer) {
      clearTimeout(this.nodeReconnectTimer);
      this.nodeReconnectTimer = null;
    }
    this.clearNodeTimers();
    this.coalescer?.dispose();
    if (this.nodeWs) {
      const old = this.nodeWs;
      this.nodeWs = null;
      try {
        old.close(1000, "Reconnecting");
      } catch {
        // catch-ok: closing stale node socket before reconnect
      }
    }

    this.nodeStopped = false;
    this.nodeConnected = false;
    this.nodeConnecting = true;
    this.nodeLastError = null;
    this.activeNodeId = config.nodeId;
    this.activeNodeName = config.nodeName;
    this.activeRelayUrl = config.relayUrl;
    this.activeToken = config.token;
    this.activeDeviceId = config.deviceId || config.nodeId;
    this.activeApprovalSecret = config.approvalSecret || "";

    this.coalescer = protocolMod.createEventCoalescer({
      flushMs: this.coalesceMs,
      immediateFirstText: true,
      onFlush: (events) => {
        if (!this.nodeConnected || events.length === 0) return;
        const scrubbed = events.map((ev) =>
          scrubValueSecrets(ev, [this.activeToken, this.activeApprovalSecret])
        );
        const outFrame = {
          type: "node_events",
          nodeId: this.activeNodeId,
          events: scrubbed
        };
        this.sendNodeFrame(outFrame);
        this.rtcBridge.broadcastStreamFrame(outFrame, (payload) => this.emitEvent(payload));
      }
    });
    this.activeRtcDirectEnabled = this.readPaDesktopSettings(configMod).rtcDirectEnabled !== false;

    const wsUrl = configMod.buildNodeWsUrl(
      config.relayUrl,
      config.nodeId,
      config.token,
      config.deviceId || config.nodeId
    );
    await this.openNodeSocket(wsUrl, config, configMod, protocolMod);
  }

  private openNodeSocket(
    wsUrl: string,
    config: PaRawNodeConfig,
    configMod: PaRelayConfigModule,
    protocolMod: PaRelayProtocolModule
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        resolve();
      };
      const settleErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        settleErr(new Error("Node Uplink WebSocket connection timed out"));
      }, CONNECT_WAIT_TIMEOUT_MS);
      connectTimer.unref?.();

      let ws: WebSocket;
      try {
        ws = this.createWebSocket(wsUrl);
      } catch (err) {
        const error = new Error(sanitizeErrorText(err, config.token));
        this.nodeConnecting = false;
        this.nodeLastError = error.message;
        this.scheduleNodeReconnect(config, configMod, protocolMod);
        settleErr(error);
        return;
      }

      this.nodeWs = ws;

      ws.addEventListener("open", () => {
        if (this.nodeWs !== ws || this.disposed) return;
        this.nodeConnected = true;
        this.nodeConnecting = false;
        this.nodeLastError = null;
        this.nodeRetryDelayMs = 500;
        this.lastSnapshotDigest = "";

        void this.collectLocalProjects(configMod, config.projects)
          .then((projects) => {
            this.cachedProjectsCount = projects.length;
            if (this.nodeWs !== ws || !this.nodeConnected) return;
            this.sendNodeFrame(
              protocolMod.normalizeNodeHello({
                nodeId: config.nodeId,
                deviceId: config.deviceId || config.nodeId,
                capabilities: protocolMod.PA_NODE_CAPABILITIES ? [...protocolMod.PA_NODE_CAPABILITIES] : [],
                name: config.nodeName,
                platform: process.platform,
                arch: process.arch,
                hostname: os.hostname(),
                hubVersion: this.hubVersion,
                projects
              })
            );
            return this.pushSnapshotNow(true);
          })
          .then(() => {
            void this.emitStateChanged();
            settleOk();
          })
          .catch((err) => {
            this.nodeLastError = sanitizeErrorText(err, config.token);
            settleOk();
          });

        this.snapshotTimer = setInterval(() => {
          void this.pushSnapshotNow(false);
        }, this.snapshotIntervalMs);
        this.snapshotTimer.unref?.();

        this.nodePingTimer = setInterval(() => {
          this.sendNodeFrame({ type: "ping", ts: Date.now() });
        }, PING_INTERVAL_MS);
        this.nodePingTimer.unref?.();
      });

      ws.addEventListener("message", (evt) => {
        const frame = protocolMod.safeParseJsonFrame(normalizeWsMessageData(evt.data));
        if (!frame) return;
        if (frame.type === "cmd_dispatch") {
          void this.handleDownlinkCommand(frame);
        } else if (frame.type === "pair_pending" && frame.request && typeof frame.request === "object") {
          this.emitEvent({ type: "pair_pending", request: frame.request as PaPendingPairRequest });
        } else if (frame.type === "rtc_signal") {
          this.rtcBridge.handleIncomingSignal(frame, this.activeRtcDirectEnabled, (p) => this.emitEvent(p));
        } else if (frame.type === "ping") {
          this.sendNodeFrame({ type: "pong", ts: frame.ts ?? Date.now() });
        }
      });

      ws.addEventListener("error", (evt) => {
        const msg =
          (evt as { message?: string; error?: unknown })?.message ||
          ((evt as { error?: unknown })?.error
            ? sanitizeErrorText((evt as { error?: unknown }).error, config.token)
            : "Node Uplink WebSocket error");
        this.nodeLastError = sanitizeErrorText(msg, config.token);
        if (!settled) {
          this.nodeConnecting = false;
          settleErr(new Error(this.nodeLastError));
        }
      });

      ws.addEventListener("close", (evt) => {
        if (this.nodeWs === ws) {
          this.nodeWs = null;
          this.nodeConnected = false;
          this.nodeConnecting = false;
          this.clearNodeTimers();
          if (!settled) {
            const reason = (evt as { reason?: string })?.reason || `code ${(evt as { code?: number })?.code ?? 1006}`;
            this.nodeLastError = `Node Uplink closed (${reason})`;
            settleErr(new Error(this.nodeLastError));
          }
          if ((evt as { code?: number })?.code === 1008) {
            this.nodeStopped = true;
          }
          if (!this.nodeStopped && !this.disposed) {
            this.scheduleNodeReconnect(config, configMod, protocolMod);
          }
          void this.emitStateChanged();
        }
      });
    });
  }

  private scheduleNodeReconnect(
    config: PaRawNodeConfig,
    configMod: PaRelayConfigModule,
    protocolMod: PaRelayProtocolModule
  ): void {
    if (this.disposed || this.nodeStopped || this.nodeReconnectTimer) return;
    const delay = this.nodeRetryDelayMs;
    this.nodeRetryDelayMs = Math.min(15_000, Math.round(this.nodeRetryDelayMs * 1.8));
    this.nodeReconnectTimer = setTimeout(() => {
      this.nodeReconnectTimer = null;
      if (this.disposed || this.nodeStopped) return;
      const latest = configMod.readPaNodeConfig(this.buildEffectiveEnv()) ?? config;
      if (!latest.relayUrl || !latest.token) return;
      const wsUrl = configMod.buildNodeWsUrl(latest.relayUrl, latest.nodeId, latest.token);
      void this.openNodeSocket(wsUrl, latest, configMod, protocolMod).catch((err) => {
        this.nodeLastError = sanitizeErrorText(err, latest.token);
      });
    }, delay);
    this.nodeReconnectTimer.unref?.();
  }

  private async startClientConnection(relayUrl: string, token: string): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.clientConnectEpoch;
    const protocolMod = await this.loadProtocolModule();
    if (this.disposed || epoch !== this.clientConnectEpoch) return;

    if (this.clientReconnectTimer) {
      clearTimeout(this.clientReconnectTimer);
      this.clientReconnectTimer = null;
    }
    this.clearClientTimers();
    if (this.clientWs) {
      const old = this.clientWs;
      this.clientWs = null;
      try {
        old.close(1000, "Reconnecting");
      } catch {
        // catch-ok: closing stale fleet client socket before reconnect
      }
    }

    this.clientStopped = false;
    this.clientConnected = false;
    this.clientConnecting = true;
    this.clientLastError = null;
    this.activeRelayUrl = relayUrl;
    this.activeToken = token;

    const wsUrl = buildClientWsUrl(relayUrl, token);
    await this.openClientSocket(wsUrl, relayUrl, token, protocolMod);
  }

  private openClientSocket(
    wsUrl: string,
    relayUrl: string,
    token: string,
    protocolMod: PaRelayProtocolModule
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let opened = false;
      let postOpenGrace: ReturnType<typeof setTimeout> | null = null;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (postOpenGrace) clearTimeout(postOpenGrace);
        resolve();
      };
      const settleErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (postOpenGrace) clearTimeout(postOpenGrace);
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        settleErr(new Error("PA Fleet Client WebSocket connection timed out"));
      }, CONNECT_WAIT_TIMEOUT_MS);
      connectTimer.unref?.();

      let ws: WebSocket;
      try {
        ws = this.createWebSocket(wsUrl);
      } catch (err) {
        const error = new Error(sanitizeErrorText(err, token));
        this.clientConnecting = false;
        this.clientLastError = error.message;
        this.scheduleClientReconnect(relayUrl, token, protocolMod);
        settleErr(error);
        return;
      }

      this.clientWs = ws;

      ws.addEventListener("open", () => {
        if (this.clientWs !== ws || this.disposed) return;
        opened = true;
        this.clientConnected = true;
        this.clientConnecting = false;
        this.clientLastError = null;
        this.clientRetryDelayMs = 500;
        this.fleetState = {
          ...this.fleetState,
          connected: true,
          connecting: false,
          relayUrl,
          lastError: null
        };
        this.clientPingTimer = setInterval(() => {
          this.sendClientFrame({ type: "ping", ts: Date.now() });
        }, PING_INTERVAL_MS);
        this.clientPingTimer.unref?.();
        void this.emitStateChanged();
        postOpenGrace = setTimeout(() => settleOk(), 150);
        postOpenGrace.unref?.();
      });

      ws.addEventListener("message", (evt) => {
        const frame = protocolMod.safeParseJsonFrame(normalizeWsMessageData(evt.data));
        if (!frame) return;
        if (frame.type === "fleet_state") {
          const nodes = Array.isArray(frame.nodes) ? (frame.nodes as PaNodeSummary[]) : [];
          const offlineQueue = Array.isArray(frame.offlineQueue)
            ? (frame.offlineQueue as PaOfflineQueueItem[])
            : [];
          const relayCapabilities = Array.isArray(frame.relayCapabilities)
            ? frame.relayCapabilities.map((item) => String(item))
            : this.fleetState.relayCapabilities;
          const pendingPairs = Array.isArray(frame.pendingPairs)
            ? (frame.pendingPairs as PaPendingPairRequest[])
            : [];
          const devices = Array.isArray(frame.devices)
            ? (frame.devices as PaAuthorizedDevice[])
            : [];
          this.fleetState = {
            connected: this.clientConnected,
            connecting: this.clientConnecting,
            relayUrl: this.activeRelayUrl,
            lastError: null,
            ...(relayCapabilities ? { relayCapabilities } : {}),
            pendingPairs,
            devices,
            nodes,
            offlineQueue,
            updatedAt: new Date().toISOString()
          };
          this.resolveMatchingOfflineWaiters(offlineQueue);
          this.emitEvent({
            type: "fleet_state",
            fleet: this.getFleetStateSnapshot(),
            localStatus: this.buildLocalStatus({
              configured: Boolean(this.activeRelayUrl && this.activeToken),
              nodeId: this.activeNodeId,
              nodeName: this.activeNodeName,
              relayUrl: this.activeRelayUrl,
              hasToken: Boolean(this.activeToken),
              tokenMask: maskToken(this.activeToken),
              ...(this.activeDeviceId ? { deviceId: this.activeDeviceId } : {}),
              projects: [],
              autoConnectNode: true,
              autoConnectClient: true
            })
          });
          if (opened) settleOk();
          return;
        }
        if (frame.type === "dispatch_ack") {
          this.emitEvent({ type: "dispatch_ack", ack: frame as unknown as PaDispatchAckEvent });
          return;
        }
        if (frame.type === "turn_bound") {
          this.emitEvent({ type: "turn_bound", bound: frame as unknown as PaTurnBoundEvent });
          return;
        }
        if (frame.type === "pair_pending" && frame.request && typeof frame.request === "object") {
          this.emitEvent({ type: "pair_pending", request: frame.request as PaPendingPairRequest });
          return;
        }
        if (frame.type === "node_events") {
          const nodeId = String(frame.nodeId ?? "");
          const events = Array.isArray(frame.events) ? (frame.events as PaStreamEvent[]) : [];
          this.emitEvent({ type: "node_events", nodeId, events });
          return;
        }
        if (frame.type === "cmd_result") {
          this.handleClientCmdResult(frame);
        }
      });

      ws.addEventListener("error", (evt) => {
        const msg =
          (evt as { message?: string; error?: unknown })?.message ||
          ((evt as { error?: unknown })?.error
            ? sanitizeErrorText((evt as { error?: unknown }).error, token)
            : "PA Fleet Client WebSocket error");
        this.clientLastError = sanitizeErrorText(msg, token);
        if (!settled) {
          this.clientConnecting = false;
          settleErr(new Error(this.clientLastError));
        }
      });

      ws.addEventListener("close", (evt) => {
        if (this.clientWs === ws) {
          this.clientWs = null;
          this.clientConnected = false;
          this.clientConnecting = false;
          this.clearClientTimers();
          this.rejectAllPendingCommands(new Error("PA Fleet client disconnected"));
          this.fleetState = {
            ...this.fleetState,
            connected: false,
            connecting: false
          };
          if (!settled) {
            const reason = (evt as { reason?: string })?.reason || `code ${(evt as { code?: number })?.code ?? 1006}`;
            this.clientLastError = `PA Fleet client closed (${reason})`;
            settleErr(new Error(this.clientLastError));
          }
          if ((evt as { code?: number })?.code === 1008) {
            this.clientStopped = true;
          }
          if (!this.clientStopped && !this.disposed) {
            this.scheduleClientReconnect(relayUrl, token, protocolMod);
          }
          void this.emitStateChanged();
        }
      });
    });
  }

  private scheduleClientReconnect(
    relayUrl: string,
    token: string,
    protocolMod: PaRelayProtocolModule
  ): void {
    if (this.disposed || this.clientStopped || this.clientReconnectTimer) return;
    const delay = this.clientRetryDelayMs;
    this.clientRetryDelayMs = Math.min(15_000, Math.round(this.clientRetryDelayMs * 1.8));
    this.clientReconnectTimer = setTimeout(() => {
      this.clientReconnectTimer = null;
      if (this.disposed || this.clientStopped) return;
      const wsUrl = buildClientWsUrl(relayUrl, token);
      void this.openClientSocket(wsUrl, relayUrl, token, protocolMod).catch((err) => {
        this.clientLastError = sanitizeErrorText(err, token);
      });
    }, delay);
    this.clientReconnectTimer.unref?.();
  }

  private handleClientCmdResult(frame: Record<string, unknown>): void {
    handleClientCmdResultOp(this.pendingCommands, frame);
  }

  private rejectAllPendingCommands(err: Error): void {
    rejectAllPendingCommandsOp(this.pendingCommands, err);
  }

  private resolveMatchingOfflineWaiters(queue: PaOfflineQueueItem[]): void {
    resolveMatchingOfflineWaitersOp(this.offlineWaiters, queue);
  }

  private readonly sendRemoteCommandBound = (
    nodeId: string,
    action: string,
    payload: Record<string, unknown>,
    frameBuilder?: (cmdId: string) => Record<string, unknown>
  ): Promise<Record<string, unknown>> =>
    sendRemoteCommandOp({
      isConnected: () =>
        Boolean(this.clientConnected && this.clientWs && this.clientWs.readyState === WebSocket.OPEN),
      pendingCommands: this.pendingCommands,
      sendClientFrame: (frame) => this.sendClientFrame(frame),
      timeoutMs: this.remoteCommandTimeoutMs,
      nodeId,
      action,
      payload,
      frameBuilder
    });

  async remoteListSessions(params: {
    nodeId: string;
    cwd?: string;
    limit?: number;
    offset?: number;
    query?: string;
  }): Promise<{ sessions: PaRemoteSessionSummary[]; total: number }> {
    return remoteListSessionsOp(this.sendRemoteCommandBound, params);
  }

  async remoteReadHistory(params: {
    nodeId: string;
    sessionId?: string;
    sessionFile: string;
    limit?: number;
    beforeIndex?: number;
  }): Promise<PaRemoteHistoryResult> {
    return remoteReadHistoryOp(this.sendRemoteCommandBound, params);
  }

  async remoteGetModels(params: { nodeId: string; cwd?: string }): Promise<PaRemoteModelsResult> {
    return remoteGetModelsOp(this.sendRemoteCommandBound, params);
  }

  async remoteDispatch(params: {
    nodeId: string;
    prompt: string;
    cwd?: string;
    sessionId?: string;
    sessionFile?: string;
    permissionMode?: PermissionMode | string;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    streamingBehavior?: "steer" | "followUp";
  }): Promise<PaRemoteDispatchResult> {
    return remoteDispatchOp(this.sendRemoteCommandBound, params);
  }

  async remoteAbort(params: { nodeId: string; sessionId: string }): Promise<{ ok: boolean }> {
    return remoteAbortOp(this.sendRemoteCommandBound, params);
  }

  async remoteSetControl(params: PaRemoteControlInput): Promise<PaRemoteControlResult> {
    return remoteSetControlOp(this.sendRemoteCommandBound, params);
  }

  async remoteResolveApproval(
    params: PaRemoteResolveApprovalInput
  ): Promise<{ ok: boolean; error?: string }> {
    return remoteResolveApprovalOp(this.sendRemoteCommandBound, params);
  }

  async remoteGetDiff(params: { nodeId: string; cwd?: string }): Promise<PaRemoteDiffOverview> {
    return remoteGetDiffOp(this.sendRemoteCommandBound, params);
  }

  async remoteGetDiffFile(params: {
    nodeId: string;
    cwd?: string;
    filePath: string;
    staged?: boolean;
  }): Promise<PaRemoteDiffFileResult> {
    return remoteGetDiffFileOp(this.sendRemoteCommandBound, params);
  }

  remoteListFiles(params: { nodeId: string; cwd?: string; dirPath?: string; maxDepth?: number }) {
    return remoteListFilesOp(this.sendRemoteCommandBound, params);
  }

  remoteReadFile(params: { nodeId: string; cwd?: string; filePath: string }) {
    return remoteReadFileOp(this.sendRemoteCommandBound, params);
  }

  async remoteOfflineAction(params: {
    id: string;
    action: "flush" | "drop";
  }): Promise<{ ok: boolean; fleet: PaFleetState }> {
    return remoteOfflineActionOp(
      {
        isConnected: () =>
          Boolean(this.clientConnected && this.clientWs && this.clientWs.readyState === WebSocket.OPEN),
        getOfflineQueue: () => this.fleetState.offlineQueue,
        offlineWaiters: this.offlineWaiters,
        sendClientFrame: (frame) => this.sendClientFrame(frame),
        getFleetStateSnapshot: () => this.getFleetStateSnapshot()
      },
      params
    );
  }

  async remoteDispatchStatus(params: { nodeId: string; cmdId: string }): Promise<PaDispatchStatusResult> {
    return remoteDispatchStatusOp(this.sendRemoteCommandBound, params);
  }

  async remoteResumeSession(params: {
    nodeId: string;
    sessionId: string;
    streamId?: string;
    lastSeq?: number;
  }): Promise<PaResumeSessionResult> {
    return remoteResumeSessionOp(this.sendRemoteCommandBound, params);
  }

  private async resolveRelayCreds(relayOverride?: string) {
    const { rawNode } = await this.readFullConfig();
    const relayUrl = normalizeRelayHttpUrl(relayOverride || rawNode?.relayUrl || "");
    const token = rawNode?.token?.trim() || "";
    if (!relayUrl || !token) throw new Error("PA Relay URL and Token are required");
    return { relayUrl, token, deviceId: rawNode?.deviceId || rawNode?.nodeId || "" };
  }

  async pairCreate(params?: { relayUrl?: string; ttlMs?: number }): Promise<PaPairingTicket & { relayUrl: string }> {
    const { relayUrl, token, deviceId } = await this.resolveRelayCreds(params?.relayUrl);
    const ticket = await createPairingTicketHttp({ relayUrl, token, ttlMs: params?.ttlMs, createdByDeviceId: deviceId });
    const fullUrl = ticket.pairUrl.startsWith("http")
      ? ticket.pairUrl
      : `${relayUrl}${ticket.pairUrl.startsWith("/") ? "" : "/"}${ticket.pairUrl}`;
    return { ...ticket, pairUrl: fullUrl, relayUrl };
  }

  async pairClaim(params: {
    pairCode: string;
    relayUrl?: string;
    deviceName?: string;
    waitForApproval?: boolean;
    timeoutMs?: number;
  }) {
    const { configMod, rawNode } = await this.readFullConfig();
    return executeNodePairClaim({
      configMod,
      rawNode,
      env: this.buildEffectiveEnv(),
      collectProjects: (extra) => this.collectLocalProjects(configMod, extra),
      pairCode: params.pairCode,
      relayUrl: params.relayUrl,
      deviceName: params.deviceName,
      waitForApproval: params.waitForApproval,
      timeoutMs: params.timeoutMs,
      controllers: this.pairClaimControllers,
      onApproved: async (saved) => {
        this.writePaDesktopSettings(configMod, { autoConnectNode: true, autoConnectClient: true });
        await this.startNodeConnection(saved).catch((err) => {
          this.nodeLastError = sanitizeErrorText(err, [saved.token, saved.approvalSecret ?? ""]);
        });
        await this.startClientConnection(saved.relayUrl, saved.token).catch((err) => {
          this.clientLastError = sanitizeErrorText(err, saved.token);
        });
        await this.emitStateChanged();
      },
      onBackgroundError: (errorMsg) => {
        this.nodeLastError = errorMsg;
        void this.emitStateChanged();
      }
    });
  }

  async pairApprove(params: { pairId: string }): Promise<{ ok: boolean; device?: PaAuthorizedDevice }> {
    const { relayUrl, token } = await this.resolveRelayCreds();
    const res = await approvePairingHttp({ relayUrl, token, pairId: params.pairId });
    await this.emitStateChanged();
    return res;
  }

  async pairReject(params: { pairId: string }): Promise<{ ok: boolean }> {
    const { relayUrl, token } = await this.resolveRelayCreds();
    const res = await rejectPairingHttp({ relayUrl, token, pairId: params.pairId });
    await this.emitStateChanged();
    return res;
  }

  async listDevices(): Promise<{ devices: PaAuthorizedDevice[]; pendingPairs: PaPendingPairRequest[] }> {
    const { relayUrl, token } = await this.resolveRelayCreds();
    return listAuthorizedDevicesHttp({ relayUrl, token });
  }

  async revokeDevice(params: { deviceId: string }): Promise<{ ok: boolean; deviceId: string }> {
    const { relayUrl, token } = await this.resolveRelayCreds();
    const res = await revokeAuthorizedDeviceHttp({ relayUrl, token, deviceId: params.deviceId });
    this.rtcBridge.closePeer(res.deviceId, "device_revoked", (p) => this.emitEvent(p));
    await this.emitStateChanged();
    return res;
  }

  async rtcSendSignal(params: {
    connGen: string;
    targetDeviceId: string;
    targetNodeId?: string;
    signalType: "offer" | "answer" | "candidate" | "bye";
    payload: unknown;
    expiresAt?: number;
  }): Promise<{ ok: boolean }> {
    return this.rtcBridge.sendSignal(
      params,
      (frame) => this.sendNodeFrame(frame),
      (p) => this.emitEvent(p)
    );
  }

  async rtcInboundFrame(params: {
    connGen: string;
    peerDeviceId: string;
    frame: Record<string, unknown>;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.activeRtcDirectEnabled) {
      return { ok: false, error: "WebRTC direct channel is disabled" };
    }
    return await this.rtcBridge.handleInboundDataFrame(
      params,
      (sendFrame) => ({ ...this.createDownlinkContext(), sendNodeFrame: sendFrame }),
      (p) => this.emitEvent(p)
    );
  }

  private handleLocalAgentEvent(event: AgentStreamEvent): void {
    if (this.disposed) return;
    const sessionId = typeof event.sessionId === "string" ? event.sessionId.trim() : "";
    if (sessionId && !this.knownSessionIds.has(sessionId)) {
      this.knownSessionIds.add(sessionId);
      this.scheduleLifecycleSessionsChanged(sessionId);
    } else if (event.type === "agent_end" && sessionId) {
      this.scheduleLifecycleSessionsChanged(sessionId);
    }

    if (this.nodeConnected && this.coalescer) {
      const stamped = this.streamRingBuffer.stampEvent(
        sessionId,
        event as unknown as Record<string, unknown>
      );
      const scrubbed = scrubValueSecrets(stamped, [
        this.activeToken,
        this.activeApprovalSecret
      ]) as Record<string, unknown>;
      this.coalescer.push(scrubbed);
      if (
        event.type === "status" ||
        event.type === "approval_requested" ||
        event.type === "approval_resolved" ||
        event.type === "agent_end"
      ) {
        void this.pushSnapshotNow(true);
      }
    }
  }

  private scheduleLifecycleSessionsChanged(sessionId?: string): void {
    if (this.disposed) return;
    this.pendingLifecycleSessionId = sessionId;
    if (this.lifecycleSessionTimer) return;
    this.lifecycleSessionTimer = setTimeout(() => {
      this.lifecycleSessionTimer = null;
      const sid = this.pendingLifecycleSessionId;
      this.pendingLifecycleSessionId = undefined;
      this.emitEvent({
        type: "local_sessions_changed",
        reason: "agent_lifecycle",
        ...(sid ? { sessionId: sid } : {}),
        timestamp: new Date().toISOString()
      });
    }, LIFECYCLE_EVENT_DEBOUNCE_MS);
    this.lifecycleSessionTimer.unref?.();
  }

  private scheduleIndexSyncedNotice(): void {
    if (this.disposed) return;
    if (this.indexSyncDebounceTimer) {
      clearTimeout(this.indexSyncDebounceTimer);
    }
    this.indexSyncDebounceTimer = setTimeout(() => {
      this.indexSyncDebounceTimer = null;
      this.emitEvent({
        type: "local_sessions_changed",
        reason: "session_index_synced",
        timestamp: new Date().toISOString()
      });
    }, INDEX_SYNC_DEBOUNCE_MS);
    this.indexSyncDebounceTimer.unref?.();
  }

  private createDownlinkContext(): NodeDownlinkContext {
    return {
      host: this.host,
      activeNodeId: this.activeNodeId,
      activeToken: this.activeToken,
      activeApprovalSecret: this.activeApprovalSecret,
      paHomeDir: this.paHomeDir,
      piAgentHomeDir: this.piAgentHomeDir,
      knownSessionIds: this.knownSessionIds,
      dedup: this.dispatchDedup,
      streamBuffer: this.streamRingBuffer,
      prewarm: this.desktopPrewarm,
      loadProtocolModule: () => this.loadProtocolModule(),
      sendNodeFrame: (frame) => this.sendNodeFrame(frame),
      emitEvent: (payload) => this.emitEvent(payload),
      pushSnapshotNow: (force) => this.pushSnapshotNow(force)
    };
  }

  async pushSnapshotNow(force = false): Promise<void> {
    if (this.disposed || !this.nodeConnected) return;
    try {
      const { snapshot, digest } = await buildNodeSnapshotData(this.createDownlinkContext());
      if (force || digest !== this.lastSnapshotDigest) {
        this.lastSnapshotDigest = digest;
        this.lastSnapshotAt = new Date().toISOString();
        this.sendNodeFrame(snapshot);
      }
    } catch (err) {
      console.warn("[pa-fleet] pushSnapshot failed:", sanitizeErrorText(err, this.activeToken));
    }
  }

  private async handleDownlinkCommand(frame: Record<string, unknown>): Promise<void> {
    await executeNodeDownlinkCommand(this.createDownlinkContext(), frame);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const ac of [...this.pairClaimControllers]) {
      ac.abort();
    }
    this.pairClaimControllers.clear();
    this.unsubAgentEvents();
    this.unsubSessionIndex();
    if (this.indexSyncDebounceTimer) {
      clearTimeout(this.indexSyncDebounceTimer);
      this.indexSyncDebounceTimer = null;
    }
    if (this.lifecycleSessionTimer) {
      clearTimeout(this.lifecycleSessionTimer);
      this.lifecycleSessionTimer = null;
    }
    for (const waiter of [...this.offlineWaiters]) {
      clearTimeout(waiter.timer);
      this.offlineWaiters.delete(waiter);
      waiter.resolve();
    }
    this.desktopPrewarm.dispose();
    this.rtcBridge.closeAll("disposed", (p) => this.emitEvent(p));
    await this.disconnectNode({ disableAutoConnect: false }).catch(() => {
      // catch-ok: teardown errors while closing node uplink are non-fatal
    });
    await this.disconnectFleet({ disableAutoConnect: false }).catch(() => {
      // catch-ok: teardown errors while closing fleet client are non-fatal
    });
    this.eventListeners.clear();
  }
}
