import os from "node:os";
import { WebSocket } from "ws";
import type {
  AgentStreamEvent,
  PaAuthorizedDevice,
  PaDesktopConfig,
  PaDesktopConfigUpdateInput,
  PaDispatchStatusResult,
  PaEventPayload,
  PaFleetState,
  PaLocalStatus,
  PaNodeProject,
  PaOfflineQueueItem,
  PaPairingTicket,
  PaPendingPairRequest,
  PaResumeSessionResult,
  PaStateSnapshot
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  buildFleetStateUpdateHelper,
  buildLocalPaStatusHelper,
  collectLocalProjectsHelper,
  persistPaConfigUpdateHelper,
  readFullPaConfigHelper,
  readPaDesktopSettingsFile,
  sanitizeErrorText,
  selectReconnectCredentials,
  writePaDesktopSettingsFile
} from "./pa-fleet/config-helpers.js";
import { DesktopPrewarmManager } from "./pa-fleet/desktop-prewarm.js";
import { DispatchDedupLedger, SessionStreamRingBuffer } from "./pa-fleet/dispatch-dedup.js";
import { PaRtcBridge } from "./pa-fleet/rtc-bridge.js";
import {
  createPairingTicketOp,
  executeNodePairClaim,
  resolveRelayAdminCreds,
  runPairingAdminOp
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
  type OfflineWaiterEntry,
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
  closeWsSafely,
  normalizeRelayHttpUrl,
  scrubValueSecrets,
  sendNodeWsJsonFrame
} from "./pa-fleet/shared.js";
import { type NodeSocketTarget, openClientSocketOp, openNodeSocketOp } from "./pa-fleet/socket-connect.js";

export { PaRtcBridge, SessionStreamRingBuffer, sanitizeErrorText, selectReconnectCredentials };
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
  private personalSyncCtrl: {
    start(): boolean;
    stop(): void;
    handleFrame(frame: Record<string, unknown>): boolean;
    pushNow(force?: boolean): Promise<boolean>;
  } | null = null;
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
  private configUpdateSeq = 0;
  private nodeOpSeq = 0;
  private clientOpSeq = 0;
  private snapshotBuildSeq = 0;
  private lastCommittedSnapshotSeq = 0;
  private activeNodeTarget: NodeSocketTarget | null = null;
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
      env: this.buildEffectiveEnv(),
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
        console.warn(
          "[pa-fleet] event listener failed:",
          sanitizeErrorText(err, [this.activeToken, this.activeApprovalSecret])
        );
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
    extraProjects: unknown[] = [],
    allowStaleIfInflight = false
  ): Promise<PaNodeProject[]> {
    return collectLocalProjectsHelper(
      this.host,
      configMod,
      this.buildEffectiveEnv(),
      extraProjects,
      allowStaleIfInflight
    );
  }

  private async readFullConfig(allowStaleProjects = false): Promise<{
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
      env: this.buildEffectiveEnv(),
      allowStaleProjects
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

  async getState(opts?: { allowStaleProjects?: boolean }): Promise<PaStateSnapshot> {
    const { publicConfig, mobileUrl, joinCommand } = await this.readFullConfig(
      Boolean(opts?.allowStaleProjects)
    );
    return {
      config: publicConfig,
      localStatus: this.buildLocalStatus(publicConfig),
      fleet: this.getFleetStateSnapshot(),
      mobileUrl,
      joinCommand
    };
  }

  private async emitStateChanged(opts?: { allowStaleProjects?: boolean }): Promise<PaStateSnapshot> {
    const state = await this.getState(opts);
    this.emitEvent({ type: "state_changed", state });
    return state;
  }

  async autoStartIfConfigured(): Promise<void> {
    if (this.disposed) return;
    const myNodeOp = ++this.nodeOpSeq;
    const myClientOp = ++this.clientOpSeq;
    try {
      const { configMod, rawNode } = await this.readFullConfig();
      if (this.disposed) return;
      // await 期间用户若已主动 disconnect/updateConfig，以最新配置与操作序号为准
      const latestNode = configMod.readPaNodeConfig(this.buildEffectiveEnv()) ?? rawNode;
      const latestDesktop = this.readPaDesktopSettings(configMod);
      if (!latestNode?.relayUrl || !latestNode?.token) return;
      if (myNodeOp === this.nodeOpSeq && latestDesktop.autoConnectNode) {
        const nodeEpoch = ++this.nodeConnectEpoch;
        this.launchBgConnect(
          "node",
          nodeEpoch,
          () => this.startNodeConnection(latestNode, nodeEpoch),
          [latestNode.token, latestNode.approvalSecret]
        );
      }
      if (myClientOp === this.clientOpSeq && latestDesktop.autoConnectClient) {
        const clientEpoch = ++this.clientConnectEpoch;
        this.launchBgConnect(
          "client",
          clientEpoch,
          () => this.startClientConnection(latestNode.relayUrl, latestNode.token, clientEpoch),
          [latestNode.token, latestNode.approvalSecret]
        );
      }
    } catch (err) {
      console.warn(
        "[pa-fleet] autoStart skipped:",
        sanitizeErrorText(err, [this.activeToken, this.activeApprovalSecret])
      );
    }
  }

  async updateConfig(params: PaDesktopConfigUpdateInput): Promise<PaStateSnapshot> {
    const seq = ++this.configUpdateSeq;
    const myNodeOp = ++this.nodeOpSeq;
    const myClientOp = ++this.clientOpSeq;
    const env = this.buildEffectiveEnv();
    const configMod = await this.loadConfigModule();
    if (this.disposed || seq !== this.configUpdateSeq) return await this.getState();
    const persisted = await persistPaConfigUpdateHelper({
      host: this.host,
      configMod,
      env,
      input: params,
      canPatchNodeAuto: () => myNodeOp === this.nodeOpSeq,
      canPatchClientAuto: () => myClientOp === this.clientOpSeq,
      shouldAbort: () => this.disposed || seq !== this.configUpdateSeq
    });
    if (persisted.aborted || !persisted.saved || !persisted.desktop) return await this.getState();
    const { saved, desktop } = persisted;

    this.cachedProjectsCount = saved.config.projects.length;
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
      const hasCreds = Boolean(saved.config.relayUrl && saved.config.token);
      if (myNodeOp === this.nodeOpSeq) {
        if (hasCreds && desktop.autoConnectNode) {
          const nodeEpoch = ++this.nodeConnectEpoch;
          this.launchBgConnect(
            "node",
            nodeEpoch,
            () => this.startNodeConnection(saved.config, nodeEpoch),
            [saved.config.token, saved.config.approvalSecret]
          );
        } else {
          await this.disconnectNode({ disableAutoConnect: false });
          if (this.disposed || seq !== this.configUpdateSeq) return await this.getState();
        }
      }
      if (myClientOp === this.clientOpSeq) {
        if (hasCreds && desktop.autoConnectClient) {
          const clientEpoch = ++this.clientConnectEpoch;
          this.launchBgConnect(
            "client",
            clientEpoch,
            () => this.startClientConnection(saved.config.relayUrl, saved.config.token, clientEpoch),
            [saved.config.token, saved.config.approvalSecret]
          );
        } else {
          await this.disconnectFleet({ disableAutoConnect: false });
          if (this.disposed || seq !== this.configUpdateSeq) return await this.getState();
        }
      }
    }
    return await this.emitStateChanged();
  }

  private launchBgConnect(
    role: "node" | "client",
    epoch: number,
    runner: () => Promise<void>,
    secrets: string | ReadonlyArray<string | null | undefined>
  ): void {
    if (role === "node") {
      this.nodeStopped = false;
      this.nodeConnected = false;
      this.nodeConnecting = true;
      this.nodeLastError = null;
    } else {
      this.clientStopped = false;
      this.clientConnected = false;
      this.clientConnecting = true;
      this.clientLastError = null;
      this.fleetState = {
        ...this.fleetState,
        connected: false,
        connecting: true,
        relayUrl: this.activeRelayUrl,
        lastError: null
      };
    }
    void runner().catch((err) => {
      if (this.disposed) return;
      const secretList = [
        ...(Array.isArray(secrets) ? secrets : [secrets]),
        this.activeToken,
        this.activeApprovalSecret
      ];
      if (role === "node") {
        if (epoch !== this.nodeConnectEpoch || this.nodeStopped) return;
        this.nodeConnecting = false;
        this.nodeLastError = sanitizeErrorText(err, secretList);
      } else {
        if (epoch !== this.clientConnectEpoch || this.clientStopped) return;
        this.clientConnecting = false;
        this.clientLastError = sanitizeErrorText(err, secretList);
        this.fleetState = {
          ...this.fleetState,
          connecting: false,
          lastError: this.clientLastError
        };
      }
      void this.emitStateChanged();
    });
  }

  async connectNode(params?: {
    relayUrl?: string;
    token?: string;
    nodeName?: string;
    projects?: PaNodeProject[];
  }): Promise<PaStateSnapshot> {
    const myOp = ++this.nodeOpSeq;
    const configMod = await this.loadConfigModule();
    if (this.disposed || myOp !== this.nodeOpSeq) return await this.getState();
    const existing = configMod.readPaNodeConfig(this.buildEffectiveEnv());
    const relayUrl = this.pickUrl(params?.relayUrl, existing?.relayUrl);
    const token = this.pickStr(params?.token, existing?.token);
    if (!relayUrl || !token) {
      throw new Error("PA Relay URL and Token are required to connect Node Uplink");
    }

    const projects = await this.collectLocalProjects(
      configMod,
      params?.projects ?? existing?.projects ?? []
    );
    if (this.disposed || myOp !== this.nodeOpSeq) return await this.getState();
    const saved = this.writeNodeCreds(configMod, existing, {
      nodeName: params?.nodeName?.trim(),
      relayUrl,
      token,
      projects
    });
    if (this.disposed || myOp !== this.nodeOpSeq) return await this.getState();
    this.writePaDesktopSettings(configMod, { autoConnectNode: true });
    const nodeEpoch = ++this.nodeConnectEpoch;
    await this.startNodeConnection(saved.config, nodeEpoch);
    return myOp === this.nodeOpSeq ? await this.emitStateChanged() : await this.getState();
  }

  private pickUrl(raw: unknown, fallback = ""): string {
    return raw !== undefined ? normalizeRelayHttpUrl(String(raw)) : fallback;
  }

  private pickStr(raw: unknown, fallback = ""): string {
    return raw !== undefined && String(raw).trim() ? String(raw).trim() : fallback;
  }

  private writeNodeCreds(
    configMod: PaRelayConfigModule,
    existing: PaRawNodeConfig | null,
    opts: { nodeName?: string; relayUrl: string; token: string; projects: PaNodeProject[] }
  ) {
    return configMod.writePaNodeConfig(
      {
        nodeId: existing?.nodeId,
        nodeName: opts.nodeName || existing?.nodeName || os.hostname() || "Equaxis Node",
        relayUrl: opts.relayUrl,
        token: opts.token,
        ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
        ...(existing?.approvalSecret ? { approvalSecret: existing.approvalSecret } : {}),
        projects: opts.projects
      },
      this.buildEffectiveEnv()
    );
  }

  async disconnectNode(params?: { disableAutoConnect?: boolean }): Promise<PaStateSnapshot> {
    const myOp = ++this.nodeOpSeq;
    this.nodeConnectEpoch += 1;
    this.nodeStopped = true;
    this.nodeConnecting = false;
    this.nodeConnected = false;
    this.activeNodeTarget = null;
    this.snapshotBuildSeq += 1;
    this.lastCommittedSnapshotSeq = 0;
    if (this.nodeReconnectTimer) {
      clearTimeout(this.nodeReconnectTimer);
      this.nodeReconnectTimer = null;
    }
    this.clearNodeTimers();
    this.coalescer?.dispose();
    this.coalescer = null;
    const ws = this.nodeWs;
    this.nodeWs = null;
    closeWsSafely(ws, "Node disconnected");
    if (params?.disableAutoConnect !== false) {
      const configMod = await this.loadConfigModule();
      if (!this.disposed && myOp === this.nodeOpSeq) {
        this.writePaDesktopSettings(configMod, { autoConnectNode: false });
      }
    }
    this.streamRingBuffer.clear();
    this.desktopPrewarm.clear();
    this.rtcBridge.closeAll("node_disconnected", (p) => this.emitEvent(p));
    return await this.emitStateChanged({ allowStaleProjects: true });
  }

  async connectFleet(params?: { relayUrl?: string; token?: string }): Promise<PaStateSnapshot> {
    const myOp = ++this.clientOpSeq;
    const configMod = await this.loadConfigModule();
    if (this.disposed || myOp !== this.clientOpSeq) return await this.getState();
    const existing = configMod.readPaNodeConfig(this.buildEffectiveEnv());
    const relayUrl = this.pickUrl(params?.relayUrl, existing?.relayUrl);
    const token = this.pickStr(params?.token, existing?.token);
    if (!relayUrl || !token) {
      throw new Error("PA Relay URL and Token are required to connect Fleet Client");
    }
    if (params?.relayUrl !== undefined || params?.token !== undefined) {
      const projects = await this.collectLocalProjects(configMod, existing?.projects ?? []);
      if (this.disposed || myOp !== this.clientOpSeq) return await this.getState();
      this.writeNodeCreds(configMod, existing, { relayUrl, token, projects });
    }
    if (this.disposed || myOp !== this.clientOpSeq) return await this.getState();
    this.writePaDesktopSettings(configMod, { autoConnectClient: true });
    const clientEpoch = ++this.clientConnectEpoch;
    await this.startClientConnection(relayUrl, token, clientEpoch);
    return myOp === this.clientOpSeq ? await this.emitStateChanged() : await this.getState();
  }

  async disconnectFleet(params?: { disableAutoConnect?: boolean }): Promise<PaStateSnapshot> {
    const myOp = ++this.clientOpSeq;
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
    closeWsSafely(ws, "Fleet client disconnected");
    this.rejectAllPendingCommands(new Error("PA Fleet client disconnected"));
    this.fleetState = {
      ...this.fleetState,
      connected: false,
      connecting: false
    };
    if (params?.disableAutoConnect !== false) {
      const configMod = await this.loadConfigModule();
      if (!this.disposed && myOp === this.clientOpSeq) {
        this.writePaDesktopSettings(configMod, { autoConnectClient: false });
      }
    }
    return await this.emitStateChanged({ allowStaleProjects: true });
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

  private sendNodeFrameForSocket(
    ws: WebSocket | null,
    epoch: number,
    frame: Record<string, unknown>
  ): boolean {
    if (
      this.disposed ||
      this.nodeStopped ||
      epoch !== this.nodeConnectEpoch ||
      !ws ||
      this.nodeWs !== ws ||
      ws.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    return sendNodeWsJsonFrame(ws, frame);
  }

  private sendNodeFrame(frame: Record<string, unknown>, target?: NodeSocketTarget): boolean {
    return this.sendNodeFrameForSocket(
      target?.ws ?? this.nodeWs,
      target?.epoch ?? this.nodeConnectEpoch,
      frame
    );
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

  private async startNodeConnection(
    config: PaRawNodeConfig,
    preAllocatedEpoch?: number
  ): Promise<void> {
    if (this.disposed) return;
    const epoch = preAllocatedEpoch ?? ++this.nodeConnectEpoch;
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
    this.rtcBridge.closeAll("reconnecting", (p) => this.emitEvent(p));
    this.activeNodeTarget = null;
    this.lastCommittedSnapshotSeq = 0;
    const old = this.nodeWs;
    this.nodeWs = null;
    closeWsSafely(old, "Reconnecting");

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
    this.streamRingBuffer.bindIdentity(
      `${config.relayUrl}\0${config.nodeId}\0${config.deviceId || config.nodeId}`
    );

    this.coalescer = protocolMod.createEventCoalescer({
      flushMs: this.coalesceMs,
      immediateFirstText: true,
      onFlush: (events) => {
        const curTarget = this.activeNodeTarget;
        if (
          !this.nodeConnected ||
          !curTarget ||
          curTarget.epoch !== epoch ||
          curTarget.ws !== this.nodeWs ||
          events.length === 0
        ) {
          return;
        }
        const scrubbed = events.map((ev) =>
          scrubValueSecrets(ev, [curTarget.token, curTarget.approvalSecret])
        );
        const outFrame = {
          type: "node_events",
          nodeId: curTarget.nodeId,
          events: scrubbed
        };
        this.sendNodeFrameForSocket(curTarget.ws, curTarget.epoch, outFrame);
        this.rtcBridge.broadcastStreamFrame(outFrame, (payload) => this.emitEvent(payload), {
          relayEpoch: curTarget.epoch,
          nodeId: curTarget.nodeId
        });
      }
    });
    this.activeRtcDirectEnabled = this.readPaDesktopSettings(configMod).rtcDirectEnabled !== false;

    const wsUrl = configMod.buildNodeWsUrl(
      config.relayUrl,
      config.nodeId,
      config.token,
      config.deviceId || config.nodeId
    );
    await this.openNodeSocket(wsUrl, config, configMod, protocolMod, epoch);
  }

  private openNodeSocket(
    wsUrl: string,
    config: PaRawNodeConfig,
    configMod: PaRelayConfigModule,
    protocolMod: PaRelayProtocolModule,
    epoch: number
  ): Promise<void> {
    return openNodeSocketOp(
      {
        hubVersion: this.hubVersion,
        snapshotIntervalMs: this.snapshotIntervalMs,
        isDisposed: () => this.disposed,
        isStopped: () => this.nodeStopped,
        getEpoch: () => this.nodeConnectEpoch,
        getWs: () => this.nodeWs,
        setWs: (ws) => {
          this.nodeWs = ws;
          this.activeNodeTarget = ws
            ? Object.freeze({
                ws,
                epoch,
                nodeId: config.nodeId,
                relayUrl: config.relayUrl,
                token: config.token,
                approvalSecret: config.approvalSecret || ""
              })
            : null;
        },
        createWebSocket: (url) => this.createWebSocket(url),
        setConnectingFailure: (msg) => {
          this.nodeConnecting = false;
          this.nodeLastError = msg;
        },
        scheduleReconnect: () => this.scheduleNodeReconnect(config, configMod, protocolMod, epoch),
        onOpenState: () => {
          this.nodeConnected = true;
          this.nodeConnecting = false;
          this.nodeLastError = null;
          this.nodeRetryDelayMs = 500;
          this.lastSnapshotDigest = "";
          this.lastCommittedSnapshotSeq = 0;
        },
        collectLocalProjects: (mod, extra) => this.collectLocalProjects(mod, extra),
        setCachedProjectsCount: (count) => {
          this.cachedProjectsCount = count;
        },
        isConnected: () => this.nodeConnected,
        sendNodeFrame: (frame, target) => this.sendNodeFrame(frame, target),
        pushSnapshotNow: (force, target) => this.pushSnapshotNow(force, target),
        emitStateChanged: () => this.emitStateChanged(),
        setLastError: (msg) => {
          this.nodeLastError = msg;
        },
        setConnecting: (connecting) => {
          this.nodeConnecting = connecting;
        },
        setTimers: (snapshotTimer, pingTimer) => {
          this.snapshotTimer = snapshotTimer;
          this.nodePingTimer = pingTimer;
        },
        handleDownlinkCommand: (frame, target) => this.handleDownlinkCommand(frame, target),
        emitEvent: (payload) => this.emitEvent(payload),
        handleIncomingRtcSignal: (frame, target) =>
          this.rtcBridge.handleIncomingSignal(frame, this.activeRtcDirectEnabled, (p) => this.emitEvent(p), {
            relayEpoch: target.epoch,
            nodeId: target.nodeId
          }),
        onPersonalSyncOpen: (target) => {
          void this.startPersonalSyncController(target);
        },
        handlePersonalSyncFrame: (frame) => Boolean(this.personalSyncCtrl?.handleFrame(frame)),
        onClose: ({ code, settled, closeError }) => {
          this.personalSyncCtrl?.stop();
          this.nodeConnected = false;
          this.nodeConnecting = false;
          this.clearNodeTimers();
          this.streamRingBuffer.clear();
          if (!settled) {
            this.nodeLastError = closeError;
          }
          if (code === 1008) {
            this.nodeStopped = true;
          }
          if (!this.nodeStopped && !this.disposed) {
            this.scheduleNodeReconnect(config, configMod, protocolMod, epoch);
          }
          void this.emitStateChanged();
        }
      },
      { wsUrl, config, configMod, protocolMod, epoch }
    );
  }

  private scheduleNodeReconnect(
    config: PaRawNodeConfig,
    configMod: PaRelayConfigModule,
    _protocolMod: PaRelayProtocolModule,
    epoch: number
  ): void {
    if (this.disposed || this.nodeStopped || this.nodeReconnectTimer || epoch !== this.nodeConnectEpoch) {
      return;
    }
    const delay = this.nodeRetryDelayMs;
    this.nodeRetryDelayMs = Math.min(15_000, Math.round(this.nodeRetryDelayMs * 1.8));
    this.nodeReconnectTimer = setTimeout(() => {
      this.nodeReconnectTimer = null;
      if (this.disposed || this.nodeStopped || epoch !== this.nodeConnectEpoch) return;
      const latest = configMod.readPaNodeConfig(this.buildEffectiveEnv());
      const nextCreds = selectReconnectCredentials(latest, config);
      if (!nextCreds.relayUrl?.trim() || !nextCreds.token?.trim()) return;
      // 自动重连必须递增世代、清场旧 Relay RTC 会话并重建绑定新世代的 coalescer
      const nextEpoch = ++this.nodeConnectEpoch;
      this.rtcBridge.closeAll("reconnecting", (p) => this.emitEvent(p));
      void this.startNodeConnection(nextCreds, nextEpoch).catch((err) => {
        if (nextEpoch !== this.nodeConnectEpoch || this.nodeStopped || this.disposed) return;
        this.nodeLastError = sanitizeErrorText(err, [
          config.token,
          config.approvalSecret,
          nextCreds.token,
          nextCreds.approvalSecret,
          this.activeToken,
          this.activeApprovalSecret
        ]);
        void this.emitStateChanged();
      });
    }, delay);
    this.nodeReconnectTimer.unref?.();
  }

  private async startClientConnection(
    relayUrl: string,
    token: string,
    preAllocatedEpoch?: number
  ): Promise<void> {
    if (this.disposed) return;
    const epoch = preAllocatedEpoch ?? ++this.clientConnectEpoch;
    const protocolMod = await this.loadProtocolModule();
    if (this.disposed || epoch !== this.clientConnectEpoch) return;

    if (this.clientReconnectTimer) {
      clearTimeout(this.clientReconnectTimer);
      this.clientReconnectTimer = null;
    }
    this.clearClientTimers();
    const old = this.clientWs;
    this.clientWs = null;
    closeWsSafely(old, "Reconnecting");

    this.clientStopped = false;
    this.clientConnected = false;
    this.clientConnecting = true;
    this.clientLastError = null;
    this.activeRelayUrl = relayUrl;
    this.activeToken = token;

    const wsUrl = buildClientWsUrl(relayUrl, token);
    await this.openClientSocket(wsUrl, relayUrl, token, protocolMod, epoch);
  }

  private openClientSocket(
    wsUrl: string,
    relayUrl: string,
    token: string,
    protocolMod: PaRelayProtocolModule,
    epoch: number
  ): Promise<void> {
    return openClientSocketOp(
      {
        isDisposed: () => this.disposed,
        isStopped: () => this.clientStopped,
        getEpoch: () => this.clientConnectEpoch,
        getWs: () => this.clientWs,
        setWs: (ws) => { this.clientWs = ws; },
        createWebSocket: (url) => this.createWebSocket(url),
        setConnectingFailure: (msg) => { this.clientConnecting = false; this.clientLastError = msg; },
        scheduleReconnect: () => this.scheduleClientReconnect(relayUrl, token, protocolMod, epoch),
        onOpen: (activeRelayUrl) => {
          this.clientConnected = true;
          this.clientConnecting = false;
          this.clientLastError = null;
          this.clientRetryDelayMs = 500;
          this.fleetState = { ...this.fleetState, connected: true, connecting: false, relayUrl: activeRelayUrl, lastError: null };
          void this.emitStateChanged();
        },
        sendClientFrame: (frame) => this.sendClientFrame(frame),
        setPingTimer: (pingTimer) => { this.clientPingTimer = pingTimer; },
        onFleetStateFrame: ({ nodes, offlineQueue, relayCapabilities, pendingPairs, devices }) => {
          const updated = buildFleetStateUpdateHelper({
            connected: this.clientConnected, connecting: this.clientConnecting, relayUrl: this.activeRelayUrl,
            prevCaps: this.fleetState.relayCapabilities, relayCapabilities, nodes, offlineQueue, pendingPairs, devices,
            activeNodeId: this.activeNodeId, activeNodeName: this.activeNodeName, activeToken: this.activeToken, activeDeviceId: this.activeDeviceId,
            nodeConnected: this.nodeConnected, nodeConnecting: this.nodeConnecting, nodeLastError: this.nodeLastError, clientLastError: this.clientLastError,
            cachedProjectsCount: this.cachedProjectsCount, lastSnapshotAt: this.lastSnapshotAt
          });
          this.fleetState = updated.fleetState;
          this.resolveMatchingOfflineWaiters(offlineQueue);
          this.emitEvent({ type: "fleet_state", fleet: this.getFleetStateSnapshot(), localStatus: updated.localStatus });
        },
        emitEvent: (payload) => this.emitEvent(payload),
        onCmdResult: (frame) => this.handleClientCmdResult(frame),
        setLastError: (msg) => { this.clientLastError = msg; },
        setConnecting: (connecting) => { this.clientConnecting = connecting; },
        onClose: ({ code, settled, closeError }) => {
          this.clientConnected = false;
          this.clientConnecting = false;
          this.clearClientTimers();
          this.rejectAllPendingCommands(new Error("PA Fleet client disconnected"));
          this.fleetState = { ...this.fleetState, connected: false, connecting: false };
          if (!settled) this.clientLastError = closeError;
          if (code === 1008) this.clientStopped = true;
          if (!this.clientStopped && !this.disposed) this.scheduleClientReconnect(relayUrl, token, protocolMod, epoch);
          void this.emitStateChanged();
        }
      },
      { wsUrl, relayUrl, token, protocolMod, epoch }
    );
  }

  private scheduleClientReconnect(
    relayUrl: string,
    token: string,
    _protocolMod: PaRelayProtocolModule,
    epoch: number
  ): void {
    if (this.disposed || this.clientStopped || this.clientReconnectTimer || epoch !== this.clientConnectEpoch) {
      return;
    }
    const delay = this.clientRetryDelayMs;
    this.clientRetryDelayMs = Math.min(15_000, Math.round(this.clientRetryDelayMs * 1.8));
    this.clientReconnectTimer = setTimeout(() => {
      this.clientReconnectTimer = null;
      if (this.disposed || this.clientStopped || epoch !== this.clientConnectEpoch) return;
      const nextEpoch = ++this.clientConnectEpoch;
      let nextTokenCandidate = token;
      let nextApprovalCandidate: string | undefined;
      void this.loadConfigModule()
        .then((configMod) => {
          if (this.disposed || this.clientStopped || nextEpoch !== this.clientConnectEpoch) return;
          const latest = configMod.readPaNodeConfig(this.buildEffectiveEnv());
          nextApprovalCandidate = latest?.approvalSecret;
          const nextCreds = selectReconnectCredentials<{ relayUrl: string; token: string }>(
            latest,
            { relayUrl, token }
          );
          nextTokenCandidate = nextCreds.token;
          if (!nextCreds.relayUrl?.trim() || !nextCreds.token?.trim()) return;
          return this.startClientConnection(nextCreds.relayUrl, nextCreds.token, nextEpoch);
        })
        .catch((err) => {
          if (nextEpoch !== this.clientConnectEpoch || this.clientStopped || this.disposed) return;
          this.clientLastError = sanitizeErrorText(err, [
            token,
            nextTokenCandidate,
            nextApprovalCandidate,
            this.activeToken,
            this.activeApprovalSecret
          ]);
          void this.emitStateChanged();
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

  remoteListSessions(params: Parameters<typeof remoteListSessionsOp>[1]) { return remoteListSessionsOp(this.sendRemoteCommandBound, params); }
  remoteReadHistory(params: Parameters<typeof remoteReadHistoryOp>[1]) { return remoteReadHistoryOp(this.sendRemoteCommandBound, params); }
  remoteGetModels(params: Parameters<typeof remoteGetModelsOp>[1]) { return remoteGetModelsOp(this.sendRemoteCommandBound, params); }
  remoteDispatch(params: Parameters<typeof remoteDispatchOp>[1]) { return remoteDispatchOp(this.sendRemoteCommandBound, params); }
  remoteAbort(params: Parameters<typeof remoteAbortOp>[1]) { return remoteAbortOp(this.sendRemoteCommandBound, params); }
  remoteSetControl(params: Parameters<typeof remoteSetControlOp>[1]) { return remoteSetControlOp(this.sendRemoteCommandBound, params); }
  remoteResolveApproval(params: Parameters<typeof remoteResolveApprovalOp>[1]) { return remoteResolveApprovalOp(this.sendRemoteCommandBound, params); }
  remoteGetDiff(params: Parameters<typeof remoteGetDiffOp>[1]) { return remoteGetDiffOp(this.sendRemoteCommandBound, params); }
  remoteGetDiffFile(params: Parameters<typeof remoteGetDiffFileOp>[1]) { return remoteGetDiffFileOp(this.sendRemoteCommandBound, params); }
  remoteListFiles(params: Parameters<typeof remoteListFilesOp>[1]) { return remoteListFilesOp(this.sendRemoteCommandBound, params); }
  remoteReadFile(params: Parameters<typeof remoteReadFileOp>[1]) { return remoteReadFileOp(this.sendRemoteCommandBound, params); }
  remoteDispatchStatus(params: { nodeId: string; cmdId: string }): Promise<PaDispatchStatusResult> { return remoteDispatchStatusOp(this.sendRemoteCommandBound, params); }
  remoteResumeSession(params: { nodeId: string; sessionId: string; streamId?: string; lastSeq?: number }): Promise<PaResumeSessionResult> {
    return remoteResumeSessionOp(this.sendRemoteCommandBound, params);
  }
  async remoteOfflineAction(params: { id: string; action: "flush" | "drop" }): Promise<{ ok: boolean; fleet: PaFleetState }> {
    return remoteOfflineActionOp(
      {
        isConnected: () => Boolean(this.clientConnected && this.clientWs && this.clientWs.readyState === WebSocket.OPEN),
        getOfflineQueue: () => this.fleetState.offlineQueue,
        offlineWaiters: this.offlineWaiters,
        sendClientFrame: (frame) => this.sendClientFrame(frame),
        getFleetStateSnapshot: () => this.getFleetStateSnapshot()
      },
      params
    );
  }

  private async resolveRelayCreds(relayOverride?: string) {
    const configMod = await this.loadConfigModule();
    return resolveRelayAdminCreds(configMod.readPaNodeConfig(this.buildEffectiveEnv()), relayOverride);
  }

  async pairCreate(params?: { relayUrl?: string; ttlMs?: number }): Promise<PaPairingTicket & { relayUrl: string }> {
    return await createPairingTicketOp(await this.resolveRelayCreds(params?.relayUrl), params);
  }

  async pairClaim(params: { pairCode: string; relayUrl?: string; deviceName?: string; waitForApproval?: boolean; timeoutMs?: number }) {
    const myConfigSeq = ++this.configUpdateSeq;
    const myNodeOp = ++this.nodeOpSeq;
    const myClientOp = ++this.clientOpSeq;
    const { configMod, rawNode } = await this.readFullConfig();
    if (this.disposed) throw new Error("PA Fleet manager disposed");
    return executeNodePairClaim({
      configMod,
      rawNode,
      env: this.buildEffectiveEnv(),
      collectProjects: (extra) => this.collectLocalProjects(configMod, extra),
      canCommitConfig: () =>
        !this.disposed && myNodeOp === this.nodeOpSeq && myConfigSeq === this.configUpdateSeq,
      ...params,
      controllers: this.pairClaimControllers,
      onApproved: async (saved) => {
        if (this.disposed || myConfigSeq !== this.configUpdateSeq) return;
        const patch: Partial<Pick<PaDesktopSettingsFile, "autoConnectNode" | "autoConnectClient">> = {};
        if (myNodeOp === this.nodeOpSeq) patch.autoConnectNode = true;
        if (myClientOp === this.clientOpSeq) patch.autoConnectClient = true;
        if (Object.keys(patch).length > 0) this.writePaDesktopSettings(configMod, patch);
        if (myNodeOp === this.nodeOpSeq) {
          const nodeEpoch = ++this.nodeConnectEpoch;
          await this.startNodeConnection(saved, nodeEpoch).catch((err) => {
            if (nodeEpoch === this.nodeConnectEpoch && !this.nodeStopped) {
              this.nodeLastError = sanitizeErrorText(err, [
                saved.token,
                saved.approvalSecret,
                this.activeToken,
                this.activeApprovalSecret
              ]);
            }
          });
        }
        if (!this.disposed && myClientOp === this.clientOpSeq) {
          const clientEpoch = ++this.clientConnectEpoch;
          await this.startClientConnection(saved.relayUrl, saved.token, clientEpoch).catch((err) => {
            if (clientEpoch === this.clientConnectEpoch && !this.clientStopped) {
              this.clientLastError = sanitizeErrorText(err, [
                saved.token,
                saved.approvalSecret,
                this.activeToken,
                this.activeApprovalSecret
              ]);
            }
          });
        }
        if (!this.disposed) await this.emitStateChanged();
      },
      onBackgroundError: (errorMsg) => {
        this.nodeLastError = sanitizeErrorText(errorMsg, [
          this.activeToken,
          this.activeApprovalSecret
        ]);
        void this.emitStateChanged();
      }
    });
  }

  async pairApprove(params: { pairId: string }): Promise<{ ok: boolean; device?: PaAuthorizedDevice }> {
    const res = (await runPairingAdminOp("approve", await this.resolveRelayCreds(), params.pairId)) as { ok: boolean; device?: PaAuthorizedDevice };
    await this.emitStateChanged();
    return res;
  }

  async pairReject(params: { pairId: string }): Promise<{ ok: boolean }> {
    const res = (await runPairingAdminOp("reject", await this.resolveRelayCreds(), params.pairId)) as { ok: boolean };
    await this.emitStateChanged();
    return res;
  }

  async listDevices(): Promise<{ devices: PaAuthorizedDevice[]; pendingPairs: PaPendingPairRequest[] }> {
    return (await runPairingAdminOp("list", await this.resolveRelayCreds())) as { devices: PaAuthorizedDevice[]; pendingPairs: PaPendingPairRequest[] };
  }

  async revokeDevice(params: { deviceId: string }): Promise<{ ok: boolean; deviceId: string }> {
    const res = (await runPairingAdminOp("revoke", await this.resolveRelayCreds(), params.deviceId)) as { ok: boolean; deviceId: string };
    this.rtcBridge.closePeer(res.deviceId, "device_revoked", (p) => this.emitEvent(p));
    await this.emitStateChanged();
    return res;
  }

  async rtcSendSignal(params: { connGen: string; targetDeviceId: string; targetNodeId?: string; signalType: "offer" | "answer" | "candidate" | "bye"; payload: unknown; expiresAt?: number }): Promise<{ ok: boolean }> {
    return this.rtcBridge.sendSignal(params, (frame) => this.sendNodeFrame(frame, this.activeNodeTarget ?? undefined), (p) => this.emitEvent(p));
  }

  async rtcInboundFrame(params: { connGen: string; peerDeviceId: string; frame: Record<string, unknown> }): Promise<{ ok: boolean; error?: string }> {
    if (!this.activeRtcDirectEnabled) return { ok: false, error: "WebRTC direct channel is disabled" };
    const bound = this.captureBoundNodeSocket();
    if (!bound) return { ok: false, error: "Node uplink is offline" };
    return await this.rtcBridge.handleInboundDataFrame(
      params,
      (sendFrame) => ({ ...this.createDownlinkContext(bound), sendNodeFrame: sendFrame }),
      (p) => this.emitEvent(p),
      { relayEpoch: bound.epoch, nodeId: bound.nodeId },
      (outFrame) => this.sendNodeFrameForSocket(bound.ws, bound.epoch, outFrame)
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

    const boundTarget = this.activeNodeTarget;
    if (this.nodeConnected && this.coalescer && boundTarget) {
      // 先脱敏再写入流式恢复环形缓冲，保证 resume_session 补帧永不回放原始令牌
      const scrubbed = scrubValueSecrets(event, [
        boundTarget.token,
        boundTarget.approvalSecret,
        this.activeToken,
        this.activeApprovalSecret
      ]) as Record<string, unknown>;
      const stamped = this.streamRingBuffer.stampEvent(sessionId, scrubbed);
      this.coalescer.push(stamped);
      if (
        event.type === "status" ||
        event.type === "approval_requested" ||
        event.type === "approval_resolved" ||
        event.type === "agent_end"
      ) {
        void this.pushSnapshotNow(true, boundTarget);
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

  private captureBoundNodeSocket(target?: NodeSocketTarget) {
    const effective = target ?? this.activeNodeTarget;
    if (
      !effective ||
      this.disposed ||
      this.nodeStopped ||
      this.nodeWs !== effective.ws ||
      effective.epoch !== this.nodeConnectEpoch
    ) {
      return null;
    }
    return {
      ws: effective.ws,
      epoch: effective.epoch,
      nodeId: effective.nodeId,
      token: effective.token,
      approvalSecret: effective.approvalSecret
    };
  }

  private isBoundNodeAlive(bound: { ws: WebSocket; epoch: number }): boolean {
    return (
      !this.disposed &&
      !this.nodeStopped &&
      this.nodeConnected &&
      bound.epoch === this.nodeConnectEpoch &&
      this.nodeWs === bound.ws
    );
  }

  private createDownlinkContext(bound: {
    ws: WebSocket;
    epoch: number;
    nodeId: string;
    token: string;
    approvalSecret: string;
  }): NodeDownlinkContext {
    return {
      host: this.host,
      activeNodeId: bound.nodeId,
      activeToken: bound.token,
      activeApprovalSecret: bound.approvalSecret,
      paHomeDir: this.paHomeDir,
      piAgentHomeDir: this.piAgentHomeDir,
      knownSessionIds: this.knownSessionIds,
      dedup: this.dispatchDedup,
      streamBuffer: this.streamRingBuffer,
      prewarm: this.desktopPrewarm,
      loadProtocolModule: () => this.loadProtocolModule(),
      sendNodeFrame: (frame) => this.sendNodeFrameForSocket(bound.ws, bound.epoch, frame),
      emitEvent: (payload) => {
        if (!this.isBoundNodeAlive(bound)) return;
        this.emitEvent(payload);
      },
      pushSnapshotNow: (force) => {
        const target = this.activeNodeTarget;
        if (!this.isBoundNodeAlive(bound) || !target || target.ws !== bound.ws || target.epoch !== bound.epoch) {
          return Promise.resolve();
        }
        return this.pushSnapshotNow(force, target);
      }
    };
  }

  async pushSnapshotNow(force = false, target?: NodeSocketTarget): Promise<void> {
    const bound = this.captureBoundNodeSocket(target);
    if (!bound || !this.nodeConnected) return;
    const buildSeq = ++this.snapshotBuildSeq;
    try {
      const { snapshot, digest } = await buildNodeSnapshotData(this.createDownlinkContext(bound));
      if (!this.isBoundNodeAlive(bound) || buildSeq < this.lastCommittedSnapshotSeq) return;
      this.lastCommittedSnapshotSeq = buildSeq;
      if (force || digest !== this.lastSnapshotDigest) {
        this.lastSnapshotDigest = digest;
        this.lastSnapshotAt = new Date().toISOString();
        this.sendNodeFrameForSocket(bound.ws, bound.epoch, snapshot);
      }
    } catch (err) {
      console.warn(
        "[pa-fleet] pushSnapshot failed:",
        sanitizeErrorText(err, [
          bound.token,
          bound.approvalSecret,
          this.activeToken,
          this.activeApprovalSecret
        ])
      );
    }
  }

  private async handleDownlinkCommand(
    frame: Record<string, unknown>,
    target?: NodeSocketTarget
  ): Promise<void> {
    const bound = this.captureBoundNodeSocket(target);
    if (!bound) return;
    await executeNodeDownlinkCommand(this.createDownlinkContext(bound), frame);
  }

  private async startPersonalSyncController(target: NodeSocketTarget): Promise<void> {
    this.personalSyncCtrl?.stop();
    try {
      const mod = await importRepoModule<{
        createPrimaryPersonalSyncController: (opts: {
          homeDir?: string;
          sendFrame: (frame: Record<string, unknown>) => boolean;
          intervalMs?: number;
        }) => {
          start(): boolean;
          stop(): void;
          handleFrame(frame: Record<string, unknown>): boolean;
          pushNow(force?: boolean): Promise<boolean>;
        };
      }>("src/personal/index.mjs", this.repoRoot);
      if (!this.isBoundNodeAlive(target)) return;
      this.personalSyncCtrl = mod.createPrimaryPersonalSyncController({
        homeDir: this.paHomeDir,
        sendFrame: (frame) => this.sendNodeFrame(frame, target),
        intervalMs: Math.max(2000, this.snapshotIntervalMs)
      });
      this.personalSyncCtrl.start();
    } catch (err) {
      console.warn("[pa-fleet] personal sync controller init skipped:", err instanceof Error ? err.message : String(err));
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.personalSyncCtrl?.stop();
    this.personalSyncCtrl = null;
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
    this.streamRingBuffer.clear();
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
