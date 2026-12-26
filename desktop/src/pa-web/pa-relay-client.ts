import type {
  DesktopSettings,
  DesktopSettingsPatch,
  EquaxisDesktopApi,
  PaAuthorizedDevice,
  PaDesktopConfig,
  PaDispatchAckEvent,
  PaDispatchStatusResult,
  PaEventPayload,
  PaFleetState,
  PaLocalStatus,
  PaNodeSummary,
  PaPairingTicket,
  PaPendingPairRequest,
  PaRemoteControlInput,
  PaRemoteControlResult,
  PaRemoteDiffFileResult,
  PaRemoteDiffOverview,
  PaRemoteDispatchResult,
  PaRemoteFilesListResult,
  PaRemoteHistoryResult,
  PaRemoteModelsResult,
  PaRemoteReadFileResult,
  PaRemoteResolveApprovalInput,
  PaRemoteSessionSummary,
  PaResumeSessionResult,
  PaStateSnapshot,
  PaStreamEvent,
  PaTurnBoundEvent
} from "@shared/protocol";
import { DESKTOP_RPC_METHODS, type DesktopRpcApi } from "@shared/rpc/registry";
import { createWebBridgeUnsupportedError } from "../renderer/lib/client";
import { DEFAULT_CLIENT_SETTINGS } from "../renderer/store/slices/governance-slice";
import { PaWebRtcController } from "./pa-relay-rtc";

export const PA_WEB_STORAGE_KEYS = {
  token: "eq.pa.token",
  relay: "eq.pa.relay",
  deviceId: "eq.pa.devId",
  rtcEnabled: "eq.pa.rtc",
  activeNodeId: "eq.pa.node",
  sidebarCollapsed: "eq.pa.web.sbCollapsed"
} as const;

export type WebConnStatus = "disconnected" | "connecting" | "open";

export interface WebPendingPairState {
  pairId: string;
  verifyCode: string;
  expiresAt: string;
  statusText: string;
}

export interface WebUiSnapshot {
  authenticated: boolean;
  connStatus: WebConnStatus;
  relayUrl: string;
  deviceId: string;
  rtcEnabled: boolean;
  rtcDirectNodeId: string | null;
  pendingPair: WebPendingPairState | null;
  authError: string | null;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface WebSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface PaRelayWebClientOptions {
  storage?: StorageLike | null;
  locationHref?: string;
  origin?: string;
  platform?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  replaceUrl?: (nextUrl: string) => void;
  cmdTimeoutMs?: number;
}

interface PendingRpcEntry {
  action: string;
  nodeId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface OfflineWaiterEntry {
  itemId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
}

const DEFAULT_CMD_TIMEOUT_MS = 30_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const PAIR_POLL_INTERVAL_MS = 1_500;

function normalizeHttpOrigin(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/\/+$/, "");
}

function buildClientWsUrl(baseHttp: string, token: string, deviceId: string): string {
  const url = new URL(baseHttp);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws/client`;
  url.searchParams.set("token", token);
  if (deviceId) {
    url.searchParams.set("deviceId", deviceId);
  }
  return url.toString();
}

function createRandomDeviceId(): string {
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseBootstrapUrlParams(rawHref: string): {
  token?: string;
  relay?: string;
  pairId?: string;
  cleanedHref?: string;
} {
  if (!rawHref) return {};
  try {
    const parsed = new URL(rawHref);
    const hashRaw = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "";
    const hashParams = hashRaw.includes("=") ? new URLSearchParams(hashRaw) : new URLSearchParams();
    const relay = normalizeHttpOrigin(hashParams.get("relay") ?? parsed.searchParams.get("relay") ?? "");
    const token = (hashParams.get("token") ?? "").trim();
    const pairId = (hashParams.get("pair") ?? hashParams.get("pairId") ?? parsed.searchParams.get("pair") ?? "").trim();

    if (!relay && !token && !pairId) return {};

    hashParams.delete("relay");
    hashParams.delete("token");
    hashParams.delete("pair");
    hashParams.delete("pairId");
    parsed.searchParams.delete("relay");
    parsed.searchParams.delete("pair");
    const nextHash = hashParams.toString();
    parsed.hash = nextHash ? `#${nextHash}` : "";
    return {
      ...(token ? { token } : {}),
      ...(relay ? { relay } : {}),
      ...(pairId ? { pairId } : {}),
      cleanedHref: `${parsed.pathname}${parsed.search}${parsed.hash}`
    };
  } catch {
    // catch-ok: URL 解析异常时跳过 hash 提取
    return {};
  }
}

/**
 * 纯浏览器端 PA Relay 传输客户端：
 * 实现 `EquaxisDesktopApi`，将桌面端 `useDesktopStore` / `RemoteNodeWorkspace`
 * 的 PA 多机远控操作无缝映射到 Cloudflare Worker `/ws/client` + `/api/pair/*` + 可选 WebRTC 直连。
 */
export class PaRelayWebClient {
  readonly api: EquaxisDesktopApi;
  private readonly storage: StorageLike | null;
  private readonly defaultOrigin: string;
  private readonly platformLabel: string;
  private readonly fetchFn: typeof fetch;
  private readonly wsFactory: (url: string) => WebSocketLike;
  private readonly cmdTimeoutMs: number;
  private readonly rtc: PaWebRtcController;

  private token = "";
  private relayOverride = "";
  private deviceId = "";
  private rtcEnabled = true;
  private initPairId = "";

  private connStatus: WebConnStatus = "disconnected";
  private ws: WebSocketLike | null = null;
  private wsGen = 0;
  private retryDelayMs = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  private pendingStreamResume = false;
  private readonly visibilityHandler: (() => void) | null = null;
  private disposed = false;

  private pendingPair: WebPendingPairState | null = null;
  private pairPollTimer: ReturnType<typeof setInterval> | null = null;
  private pairGen = 0;
  private pairClaimInFlight = false;
  private authError: string | null = null;
  private lastError: string | null = null;
  private settingsCache: DesktopSettings;

  private seq = 0;
  private fleetState: PaFleetState = {
    connected: false,
    connecting: false,
    nodes: [],
    offlineQueue: []
  };

  private readonly streamCursors = new Map<string, { streamId: string; lastSeq: number }>();
  private readonly pendingCommands = new Map<string, PendingRpcEntry>();
  private readonly offlineWaiters = new Set<OfflineWaiterEntry>();
  private readonly paListeners = new Set<(event: PaEventPayload) => void>();
  private readonly uiListeners = new Set<(snap: WebUiSnapshot) => void>();

  constructor(options: PaRelayWebClientOptions = {}) {
    this.storage =
      options.storage !== undefined
        ? options.storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    this.defaultOrigin = normalizeHttpOrigin(
      options.origin ?? (typeof window !== "undefined" ? window.location.origin : "")
    );
    this.platformLabel =
      options.platform ??
      (typeof navigator !== "undefined" && navigator.platform ? navigator.platform : "web");
    this.fetchFn =
      options.fetchImpl ??
      ((input, init) => globalThis.fetch(input, init));
    this.wsFactory =
      options.webSocketFactory ??
      ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.cmdTimeoutMs = options.cmdTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
    this.settingsCache = structuredClone(DEFAULT_CLIENT_SETTINGS);

    const savedTheme = this.readStore("equaxis.desktop.theme");
    const savedBrand = this.readStore("equaxis.desktop.brandTheme");
    const savedLocale = this.readStore("equaxis.desktop.locale");
    if (savedTheme === "dark" || savedTheme === "light" || savedTheme === "system") {
      this.settingsCache.appearance.theme = savedTheme;
    }
    if (savedBrand === "obsidian" || savedBrand === "celadon" || savedBrand === "atelier") {
      this.settingsCache.appearance.brandTheme = savedBrand;
    }
    if (savedLocale === "zh" || savedLocale === "en") {
      this.settingsCache.appearance.locale = savedLocale;
    }

    this.rtc = new PaWebRtcController({
      sendWsSignal: (frame) => this.sendWsFrame(frame),
      onInboundFrame: (frame) => this.handleRelayFrame(frame),
      onTransportChanged: () => this.emitUiState()
    });

    this.token = this.readStore(PA_WEB_STORAGE_KEYS.token);
    this.relayOverride = normalizeHttpOrigin(this.readStore(PA_WEB_STORAGE_KEYS.relay));
    this.deviceId = this.readStore(PA_WEB_STORAGE_KEYS.deviceId);
    if (!this.deviceId) {
      this.deviceId = createRandomDeviceId();
      this.writeStore(PA_WEB_STORAGE_KEYS.deviceId, this.deviceId);
    }
    this.rtcEnabled = this.readStore(PA_WEB_STORAGE_KEYS.rtcEnabled) !== "0";

    const href =
      options.locationHref ?? (typeof window !== "undefined" ? window.location.href : "");
    const bootParams = parseBootstrapUrlParams(href);
    if (bootParams.relay) {
      this.relayOverride = bootParams.relay;
      this.writeStore(PA_WEB_STORAGE_KEYS.relay, this.relayOverride);
    }
    if (bootParams.token) {
      this.token = bootParams.token;
      this.writeStore(PA_WEB_STORAGE_KEYS.token, this.token);
    }
    if (bootParams.pairId && !this.token) {
      this.initPairId = bootParams.pairId;
    }
    if (bootParams.cleanedHref) {
      if (options.replaceUrl) {
        options.replaceUrl(bootParams.cleanedHref);
      } else if (typeof window !== "undefined" && window.history?.replaceState) {
        try {
          window.history.replaceState(null, "", bootParams.cleanedHref);
        } catch {
          // catch-ok: history.replaceState 在受限环境下忽略
        }
      }
    }

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      this.visibilityHandler = () => {
        if (this.disposed || !this.token || document.visibilityState !== "visible") return;
        if (!this.ws || (this.ws.readyState !== 1 && this.ws.readyState !== 0)) {
          this.connectWs();
        } else if (this.ws.readyState === 1) {
          this.sendWsFrame({ type: "ping", ts: Date.now() });
        }
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }

    this.api = this.buildDesktopApi();
  }

  private readStore(key: string): string {
    try {
      return this.storage?.getItem(key)?.trim() ?? "";
    } catch {
      // catch-ok: 存储不可访问时返回空字符串
      return "";
    }
  }

  private writeStore(key: string, value: string): void {
    try {
      if (!this.storage) return;
      if (value) this.storage.setItem(key, value);
      else this.storage.removeItem(key);
    } catch {
      // catch-ok: 隐私模式存储写失败静默跳过
    }
  }

  getRelayUrl(): string {
    return this.relayOverride || this.defaultOrigin;
  }

  getInitialPairId(): string {
    return this.initPairId;
  }

  getSavedNodeId(): string {
    return this.readStore(PA_WEB_STORAGE_KEYS.activeNodeId);
  }

  saveSelectedNodeId(nodeId: string): void {
    this.writeStore(PA_WEB_STORAGE_KEYS.activeNodeId, nodeId && nodeId !== "local" ? nodeId : "");
  }

  getUiSnapshot(): WebUiSnapshot {
    const activeRtcNode = this.fleetState.nodes.find((n) => this.rtc.isDirect(n.nodeId));
    return {
      authenticated: Boolean(this.token),
      connStatus: this.connStatus,
      relayUrl: this.getRelayUrl(),
      deviceId: this.deviceId,
      rtcEnabled: this.rtcEnabled,
      rtcDirectNodeId: activeRtcNode?.nodeId ?? null,
      pendingPair: this.pendingPair ? { ...this.pendingPair } : null,
      authError: this.authError
    };
  }

  onUiStateChange(listener: (snap: WebUiSnapshot) => void): () => void {
    this.uiListeners.add(listener);
    listener(this.getUiSnapshot());
    return () => {
      this.uiListeners.delete(listener);
    };
  }

  private emitUiState(): void {
    const snap = this.getUiSnapshot();
    for (const listener of this.uiListeners) {
      listener(snap);
    }
  }

  private emitPaEvent(event: PaEventPayload): void {
    for (const listener of this.paListeners) {
      listener(event);
    }
  }

  private buildStateSnapshot(): PaStateSnapshot {
    const relayUrl = this.getRelayUrl();
    const config: PaDesktopConfig = {
      configured: Boolean(this.token && relayUrl),
      nodeId: "",
      nodeName: "Equaxis Web",
      relayUrl,
      hasToken: Boolean(this.token),
      tokenMask: this.token ? `${this.token.slice(0, 4)}***` : null,
      deviceId: this.deviceId,
      defaultRelayUrl: this.defaultOrigin,
      projects: [],
      autoConnectNode: false,
      autoConnectClient: true,
      rtcDirectEnabled: this.rtcEnabled
    };
    const localStatus: PaLocalStatus = {
      nodeConnected: false,
      nodeConnecting: false,
      nodeLastError: null,
      clientConnected: this.connStatus === "open",
      clientConnecting: this.connStatus === "connecting",
      clientLastError: this.lastError,
      nodeId: "",
      nodeName: "Equaxis Web",
      relayUrl,
      configured: config.configured,
      runningSessionsCount: 0,
      pendingApprovalCount: 0,
      registeredProjectsCount: 0
    };
    const fleet: PaFleetState = {
      ...this.fleetState,
      connected: this.connStatus === "open",
      connecting: this.connStatus === "connecting",
      relayUrl,
      lastError: this.lastError
    };
    return {
      config,
      localStatus,
      fleet,
      mobileUrl: null,
      joinCommand: null
    };
  }

  private async httpJson<T>(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    withAuth = true,
    relayBase?: string,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const base = normalizeHttpOrigin(relayBase ?? this.getRelayUrl());
    if (!base) {
      throw new Error("Relay address is not configured");
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(extraHeaders ?? {})
    };
    if (withAuth && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const res = await this.fetchFn(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // catch-ok: 非 JSON 响应回退为空对象按 HTTP 状态码报错
    }
    if (!res.ok || parsed.ok === false) {
      throw new Error(String(parsed.error || `HTTP ${res.status}`));
    }
    return parsed as T;
  }

  private sendWsFrame(frame: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      // catch-ok: WebSocket 发送失败由调用方提示错误
      return false;
    }
  }

  private sendRemoteCommand(
    nodeId: string,
    action: string,
    payload: Record<string, unknown>,
    customFrameBuilder?: (cmdId: string) => Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const targetNode = String(nodeId || "").trim();
    if (!targetNode) {
      return Promise.reject(new Error("Target nodeId is required"));
    }
    const canRtc = !customFrameBuilder && this.rtc.canSendAction(targetNode, action);
    const wsReady = Boolean(this.ws && this.ws.readyState === 1);
    if (!canRtc && !wsReady) {
      return Promise.reject(new Error("Relay WebSocket is not connected"));
    }

    const cmdId = `w_${Date.now().toString(36)}_${(++this.seq).toString(36)}`;
    const frame = customFrameBuilder
      ? customFrameBuilder(cmdId)
      : { type: "client_cmd", cmdId, nodeId: targetNode, action, payload };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(cmdId);
        reject(new Error(`Remote command "${action}" timed out`));
      }, this.cmdTimeoutMs);
      this.pendingCommands.set(cmdId, { action, nodeId: targetNode, timer, resolve, reject });

      const sent = canRtc ? this.rtc.sendFrame(frame) || this.sendWsFrame(frame) : this.sendWsFrame(frame);
      if (!sent) {
        clearTimeout(timer);
        this.pendingCommands.delete(cmdId);
        reject(new Error(`Failed to dispatch "${action}"`));
      }
    });
  }

  private rejectPendingCommands(err: Error): void {
    for (const [cmdId, entry] of this.pendingCommands.entries()) {
      clearTimeout(entry.timer);
      this.pendingCommands.delete(cmdId);
      entry.reject(err);
    }
  }

  private stopPairPolling(): void {
    if (this.pairPollTimer !== null) {
      clearInterval(this.pairPollTimer);
      this.pairPollTimer = null;
    }
  }

  private stopKeepalive(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.missedPongs = 0;
  }

  private startKeepalive(myGen: number): void {
    this.stopKeepalive();
    this.pingTimer = setInterval(() => {
      if (myGen !== this.wsGen || !this.ws || this.ws.readyState !== 1) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (this.missedPongs >= 2) {
        this.stopKeepalive();
        try {
          this.ws.close(4000, "Keepalive timeout");
        } catch {
          // catch-ok: 心跳超时主动触发重连
        }
        return;
      }
      this.missedPongs += 1;
      this.sendWsFrame({ type: "ping", ts: Date.now() });
    }, KEEPALIVE_INTERVAL_MS);
  }

  connectWs(): void {
    if (this.disposed || !this.token) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopKeepalive();
    this.wsGen += 1;
    const myGen = this.wsGen;
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      try {
        prev.close(1000, "Reconnect");
      } catch {
        // catch-ok: 关闭旧 WebSocket 准备重连
      }
    }

    const baseHttp = this.getRelayUrl();
    if (!baseHttp) return;

    this.connStatus = "connecting";
    this.lastError = null;
    this.emitUiState();

    const socket = this.wsFactory(buildClientWsUrl(baseHttp, this.token, this.deviceId));
    this.ws = socket;

    socket.onopen = () => {
      if (myGen !== this.wsGen || this.disposed) return;
      this.connStatus = "open";
      this.retryDelayMs = 500;
      this.missedPongs = 0;
      this.lastError = null;
      this.startKeepalive(myGen);
      this.emitUiState();
      this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
    };

    socket.onmessage = (evt) => {
      if (myGen !== this.wsGen || this.disposed) return;
      this.missedPongs = 0;
      let frame: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(String(evt.data));
        if (parsed && typeof parsed === "object") frame = parsed as Record<string, unknown>;
      } catch {
        // catch-ok: 丢弃非法 JSON 帧
      }
      if (frame) this.handleRelayFrame(frame);
    };

    socket.onclose = (ev) => {
      if (myGen !== this.wsGen) return;
      this.stopKeepalive();
      this.rtc.close(false);
      this.connStatus = "disconnected";
      this.rejectPendingCommands(new Error("WebSocket disconnected"));

      if (ev?.code === 1008) {
        this.token = "";
        this.pendingStreamResume = false;
        this.streamCursors.clear();
        this.writeStore(PA_WEB_STORAGE_KEYS.token, "");
        this.authError = "设备授权已失效或被撤销，请重新配对";
        this.fleetState = { connected: false, connecting: false, nodes: [], offlineQueue: [] };
        this.emitUiState();
        this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
        return;
      }

      if (this.streamCursors.size > 0) {
        this.pendingStreamResume = true;
      }

      this.emitUiState();
      if (!this.disposed && this.token) {
        const jitter = Math.round(this.retryDelayMs * (0.75 + Math.random() * 0.5));
        this.retryDelayMs = Math.min(10_000, Math.round(this.retryDelayMs * 1.6));
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.disposed && this.token && myGen === this.wsGen) {
            this.connectWs();
          }
        }, jitter);
      }
    };

    socket.onerror = () => {
      if (myGen !== this.wsGen) return;
      this.lastError = "Relay WebSocket error";
    };
  }

  private dedupNodeEvents(nodeId: string, events: PaStreamEvent[]): PaStreamEvent[] {
    if (!nodeId || events.length === 0) return events;
    const out: PaStreamEvent[] = [];
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      const raw = ev as unknown as Record<string, unknown>;
      const streamId = typeof raw.streamId === "string" ? raw.streamId.trim() : "";
      const seq = raw.seq;
      if (streamId && typeof seq === "number" && Number.isFinite(seq)) {
        const rawSid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
        const sid = rawSid || "__node__";
        const key = `${nodeId}\0${sid}`;
        const prev = this.streamCursors.get(key);
        if (prev && prev.streamId === streamId && seq <= prev.lastSeq) {
          continue;
        }
        this.streamCursors.delete(key);
        this.streamCursors.set(key, { streamId, lastSeq: seq });
        while (this.streamCursors.size > 256) {
          const oldest = this.streamCursors.keys().next().value;
          if (oldest === undefined) break;
          this.streamCursors.delete(oldest);
        }
      }
      out.push(ev);
    }
    return out;
  }

  private resumeTrackedStreamsAfterReconnect(nodes: PaNodeSummary[]): void {
    const myGen = this.wsGen;
    const onlineNodes = new Map<string, PaNodeSummary>();
    for (const n of nodes) {
      if (n.online) onlineNodes.set(n.nodeId, n);
    }
    for (const [key, cursor] of [...this.streamCursors.entries()]) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const nodeId = key.slice(0, sep);
      const sessionId = key.slice(sep + 1);
      if (!sessionId || sessionId === "__node__") continue;
      const node = onlineNodes.get(nodeId);
      if (!node) continue;
      if (
        Array.isArray(node.capabilities) &&
        node.capabilities.length > 0 &&
        !node.capabilities.includes("stream_seq_v1")
      ) {
        continue;
      }
      void this.sendRemoteCommand(nodeId, "resume_session", {
        sessionId,
        streamId: cursor.streamId,
        lastSeq: cursor.lastSeq
      })
        .then((res) => {
          if (this.disposed || myGen !== this.wsGen) return;
          const data = (res.data ?? {}) as Partial<PaResumeSessionResult>;
          if (!res.ok || data.snapshotRequired === true) {
            this.streamCursors.delete(key);
            this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
            return;
          }
          const rawEvents = Array.isArray(data.events) ? (data.events as PaStreamEvent[]) : [];
          if (rawEvents.length === 0) return;
          const normalized = rawEvents.map((ev) => ({
            ...ev,
            sessionId: (ev as unknown as Record<string, unknown>).sessionId
              ? ev.sessionId
              : sessionId
          }));
          const deduped = this.dedupNodeEvents(nodeId, normalized);
          if (deduped.length > 0) {
            this.emitPaEvent({ type: "node_events", nodeId, events: deduped });
          }
        })
        .catch(() => {
          // catch-ok: 重连补帧失败时不阻断主通道，等待下次快照或用户刷新恢复
        });
    }
  }

  private handleRelayFrame(frame: Record<string, unknown>): void {
    const ftype = String(frame.type ?? "");
    if (ftype === "pong") return;

    if (ftype === "fleet_state") {
      const nodes = Array.isArray(frame.nodes) ? (frame.nodes as PaNodeSummary[]) : [];
      const offlineQueue = Array.isArray(frame.offlineQueue) ? frame.offlineQueue : [];
      const devices = Array.isArray(frame.devices)
        ? (frame.devices as PaAuthorizedDevice[])
        : undefined;
      const pendingPairs = Array.isArray(frame.pendingPairs)
        ? (frame.pendingPairs as PaPendingPairRequest[])
        : undefined;
      const relayCapabilities = Array.isArray(frame.relayCapabilities)
        ? frame.relayCapabilities.map(String)
        : undefined;

      this.fleetState = {
        connected: this.connStatus === "open",
        connecting: this.connStatus === "connecting",
        relayUrl: this.getRelayUrl(),
        lastError: this.lastError,
        ...(relayCapabilities ? { relayCapabilities } : {}),
        ...(pendingPairs ? { pendingPairs } : {}),
        ...(devices ? { devices } : {}),
        nodes,
        offlineQueue: offlineQueue as PaFleetState["offlineQueue"],
        updatedAt: new Date().toISOString()
      };

      const offlineIds = new Set(this.fleetState.offlineQueue.map((item) => item.id));
      for (const waiter of [...this.offlineWaiters]) {
        if (!offlineIds.has(waiter.itemId)) {
          clearTimeout(waiter.timer);
          this.offlineWaiters.delete(waiter);
          waiter.resolve();
        }
      }

      const snapshot = this.buildStateSnapshot();
      this.emitPaEvent({
        type: "fleet_state",
        fleet: snapshot.fleet,
        localStatus: snapshot.localStatus
      });

      const savedId = this.getSavedNodeId();
      const targetNode =
        nodes.find((n) => n.nodeId === savedId && n.online) ??
        nodes.find((n) => n.online) ??
        null;
      void this.rtc.maybeStart(targetNode, this.connStatus === "open", this.rtcEnabled);
      if (this.connStatus === "open" && this.pendingStreamResume) {
        this.pendingStreamResume = false;
        this.resumeTrackedStreamsAfterReconnect(nodes);
      }
      this.emitUiState();
      return;
    }

    if (ftype === "rtc_signal") {
      this.rtc.handleSignal(frame);
      return;
    }
    if (ftype === "rtc_signal_error") {
      this.rtc.handleSignalError(frame.connGen);
      return;
    }
    if (ftype === "pair_pending" && frame.request && typeof frame.request === "object") {
      this.emitPaEvent({ type: "pair_pending", request: frame.request as PaPendingPairRequest });
      return;
    }
    if (ftype === "dispatch_ack") {
      this.emitPaEvent({
        type: "dispatch_ack",
        ack: frame as unknown as PaDispatchAckEvent
      });
      return;
    }
    if (ftype === "turn_bound") {
      this.emitPaEvent({
        type: "turn_bound",
        bound: frame as unknown as PaTurnBoundEvent
      });
      return;
    }
    if (ftype === "node_events") {
      const nodeId = String(frame.nodeId ?? "");
      const incoming = Array.isArray(frame.events) ? (frame.events as PaStreamEvent[]) : [];
      const events = this.dedupNodeEvents(nodeId, incoming);
      if (events.length === 0) return;
      this.emitPaEvent({
        type: "node_events",
        nodeId,
        events
      });
      return;
    }
    if (ftype === "cmd_result") {
      const cmdId = typeof frame.cmdId === "string" ? frame.cmdId : "";
      let entry = cmdId ? this.pendingCommands.get(cmdId) : undefined;
      let resolvedKey = cmdId;
      if (!entry && frame.action === "resolve_approval" && (!cmdId || cmdId.startsWith("app_"))) {
        const nodeId = String(frame.nodeId ?? "");
        for (const [k, cand] of this.pendingCommands.entries()) {
          if (cand.action === "resolve_approval" && cand.nodeId === nodeId) {
            entry = cand;
            resolvedKey = k;
            break;
          }
        }
      }
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pendingCommands.delete(resolvedKey);
      entry.resolve(frame);
    }
  }

  async startPairClaim(params: {
    pairCode?: string;
    pairId?: string;
    deviceName?: string;
    relayUrl?: string;
  }): Promise<void> {
    if (this.pairClaimInFlight) return;
    this.pairClaimInFlight = true;
    this.stopPairPolling();
    const myPairGen = ++this.pairGen;
    this.authError = null;
    if (params.relayUrl !== undefined) {
      this.relayOverride = normalizeHttpOrigin(params.relayUrl);
      this.writeStore(PA_WEB_STORAGE_KEYS.relay, this.relayOverride);
    }
    const cleanName =
      params.deviceName?.trim() || `Equaxis Web (${this.platformLabel.slice(0, 16)})`;
    try {
      const res = await this.httpJson<{
        ok: boolean;
        pairId: string;
        verifyCode: string;
        claimSecret?: string;
        expiresAt: string;
      }>(
        "/api/pair/claim",
        "POST",
        {
          ...(params.pairId ? { pairId: params.pairId.trim() } : {}),
          ...(params.pairCode ? { pairCode: params.pairCode.trim() } : {}),
          deviceId: this.deviceId,
          deviceName: cleanName,
          role: "client",
          platform: "web"
        },
        false
      );
      if (this.disposed || myPairGen !== this.pairGen) return;
      this.pendingPair = {
        pairId: res.pairId,
        verifyCode: res.verifyCode,
        expiresAt: res.expiresAt,
        statusText: "正在等待已授权电脑批准本次接入…"
      };
      this.emitUiState();

      const activePairId = res.pairId;
      const activeClaimSecret = typeof res.claimSecret === "string" ? res.claimSecret : "";
      let pollInFlight = false;
      this.pairPollTimer = setInterval(() => {
        if (this.disposed || myPairGen !== this.pairGen || !this.pendingPair || this.token) {
          this.stopPairPolling();
          return;
        }
        if (pollInFlight) return;
        pollInFlight = true;
        void this.httpJson<{
          ok: boolean;
          status: string;
          deviceToken?: string;
        }>(
          `/api/pair/status?pairId=${encodeURIComponent(activePairId)}&deviceId=${encodeURIComponent(this.deviceId)}`,
          "GET",
          undefined,
          false,
          undefined,
          activeClaimSecret ? { "X-Equaxis-Claim-Secret": activeClaimSecret } : undefined
        )
          .then((st) => {
            if (this.disposed || myPairGen !== this.pairGen) return;
            if (st.status === "approved" && st.deviceToken) {
              this.stopPairPolling();
              this.pendingPair = null;
              this.authError = null;
              this.token = st.deviceToken;
              this.writeStore(PA_WEB_STORAGE_KEYS.token, this.token);
              this.emitUiState();
              this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
              this.connectWs();
              return;
            }
            if (
              st.status === "rejected" ||
              st.status === "expired" ||
              st.status === "consumed"
            ) {
              this.stopPairPolling();
              this.pendingPair = null;
              this.authError =
                st.status === "rejected"
                  ? "电脑端已拒绝本次配对请求"
                  : st.status === "consumed"
                    ? "配对票据已被使用，请重新生成"
                    : "配对票据已过期，请重试";
              this.emitUiState();
            }
          })
          .catch((err) => {
            if (this.disposed || myPairGen !== this.pairGen) return;
            const msg = err instanceof Error ? err.message : String(err);
            if (
              msg.includes("pair_not_found") ||
              msg.includes("claim_secret_required") ||
              msg.includes("invalid_claim_secret") ||
              msg.includes("device_mismatch")
            ) {
              this.stopPairPolling();
              this.pendingPair = null;
              this.authError = msg.includes("pair_not_found")
                ? "配对票据失效或不存在，请重新生成"
                : "配对凭证校验失败，请重新生成配对码";
              this.emitUiState();
            }
          })
          .finally(() => {
            pollInFlight = false;
          });
      }, PAIR_POLL_INTERVAL_MS);
    } catch (err) {
      if (this.disposed || myPairGen !== this.pairGen) return;
      this.pendingPair = null;
      this.authError = err instanceof Error ? err.message : String(err);
      this.emitUiState();
      throw err;
    } finally {
      if (myPairGen === this.pairGen) {
        this.pairClaimInFlight = false;
      }
    }
  }

  cancelPairClaim(): void {
    this.pairGen += 1;
    this.pairClaimInFlight = false;
    this.stopPairPolling();
    this.pendingPair = null;
    this.authError = null;
    this.emitUiState();
  }

  connectWithToken(rawToken: string, rawRelayUrl?: string): void {
    const cleanToken = rawToken.trim();
    if (!cleanToken) {
      this.authError = "请输入有效的 PA Token";
      this.emitUiState();
      return;
    }
    this.pairGen += 1;
    this.pairClaimInFlight = false;
    this.stopPairPolling();
    this.pendingPair = null;
    this.authError = null;
    if (rawRelayUrl !== undefined) {
      this.relayOverride = normalizeHttpOrigin(rawRelayUrl);
      this.writeStore(PA_WEB_STORAGE_KEYS.relay, this.relayOverride);
    }
    this.token = cleanToken;
    this.writeStore(PA_WEB_STORAGE_KEYS.token, cleanToken);
    this.emitUiState();
    this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
    this.connectWs();
  }

  logout(): void {
    this.pairGen += 1;
    this.pairClaimInFlight = false;
    this.stopPairPolling();
    this.stopKeepalive();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.wsGen += 1;
    // 先通过仍存活的 WebSocket 发送 WebRTC bye，再关闭 WS 连接
    this.rtc.close(true);
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close(1000, "User logout");
      } catch {
        // catch-ok: 退出登录关闭 WebSocket 忽略异常
      }
    }
    this.pendingStreamResume = false;
    this.streamCursors.clear();
    this.rejectPendingCommands(new Error("Logged out"));
    this.token = "";
    this.pendingPair = null;
    this.authError = null;
    this.connStatus = "disconnected";
    this.fleetState = { connected: false, connecting: false, nodes: [], offlineQueue: [] };
    this.writeStore(PA_WEB_STORAGE_KEYS.token, "");
    this.writeStore(PA_WEB_STORAGE_KEYS.activeNodeId, "");
    this.emitUiState();
    this.emitPaEvent({ type: "state_changed", state: this.buildStateSnapshot() });
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  setRtcEnabled(enabled: boolean): void {
    this.rtcEnabled = Boolean(enabled);
    this.writeStore(PA_WEB_STORAGE_KEYS.rtcEnabled, this.rtcEnabled ? "1" : "0");
    if (!this.rtcEnabled) {
      this.rtc.close(true);
    } else {
      const savedId = this.getSavedNodeId();
      const target =
        this.fleetState.nodes.find((n) => n.nodeId === savedId && n.online) ??
        this.fleetState.nodes.find((n) => n.online) ??
        null;
      void this.rtc.maybeStart(target, this.connStatus === "open", true);
    }
    this.emitUiState();
  }

  ensureRtcForNode(nodeId: string): void {
    const target = this.fleetState.nodes.find((n) => n.nodeId === nodeId && n.online) ?? null;
    void this.rtc.maybeStart(target, this.connStatus === "open", this.rtcEnabled);
  }

  dispose(): void {
    this.disposed = true;
    this.pendingStreamResume = false;
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
    }
    this.pairGen += 1;
    this.pairClaimInFlight = false;
    this.stopPairPolling();
    this.stopKeepalive();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.wsGen += 1;
    this.rtc.close(true);
    try {
      this.ws?.close(1000, "Dispose");
    } catch {
      // catch-ok: 销毁客户端时关闭 WebSocket
    }
    this.ws = null;
    this.streamCursors.clear();
    this.rejectPendingCommands(new Error("Client disposed"));
    this.paListeners.clear();
    this.uiListeners.clear();
  }

  private mergeSettingsPatch(patch: DesktopSettingsPatch): DesktopSettings {
    const cur = this.settingsCache;
    this.settingsCache = {
      ...cur,
      ...(patch.appearance ? { appearance: { ...cur.appearance, ...patch.appearance } } : {}),
      ...(patch.code ? { code: { ...cur.code, ...patch.code } } : {}),
      ...(patch.profile ? { profile: { ...cur.profile, ...patch.profile } } : {})
    };
    return structuredClone(this.settingsCache);
  }

  private buildDesktopApi(): EquaxisDesktopApi {
    const baseEntries = DESKTOP_RPC_METHODS.map((method) => [
      method,
      () => Promise.reject(createWebBridgeUnsupportedError(method))
    ]);
    const rpcStubs = Object.fromEntries(baseEntries) as unknown as DesktopRpcApi;

    const overrides: Partial<DesktopRpcApi> = {
      settingsGet: async () => structuredClone(this.settingsCache),
      settingsUpdate: async ({ patch }) => this.mergeSettingsPatch(patch),
      projectsList: async () => [],
      modelsList: async () => [],

      paGetState: async () => this.buildStateSnapshot(),
      paUpdateConfig: async (patch) => {
        if (typeof patch.rtcDirectEnabled === "boolean") {
          this.setRtcEnabled(patch.rtcDirectEnabled);
        }
        return this.buildStateSnapshot();
      },
      paConnectFleet: async (params) => {
        if (params?.token) {
          this.connectWithToken(params.token, params.relayUrl);
        } else {
          this.connectWs();
        }
        return this.buildStateSnapshot();
      },
      paDisconnectFleet: async () => {
        this.logout();
        return this.buildStateSnapshot();
      },
      paConnectNode: async () => this.buildStateSnapshot(),
      paDisconnectNode: async () => this.buildStateSnapshot(),

      paRemoteListSessions: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "list_sessions", {
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.query ? { query: params.query } : {})
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to list remote sessions"));
        const data = (res.data ?? {}) as { sessions?: PaRemoteSessionSummary[]; total?: number };
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        return { sessions, total: typeof data.total === "number" ? data.total : sessions.length };
      },

      paRemoteReadHistory: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "get_session_history", {
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          sessionFile: params.sessionFile,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.beforeIndex !== undefined ? { beforeIndex: params.beforeIndex } : {})
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to read remote session history"));
        const data = (res.data ?? {}) as Partial<PaRemoteHistoryResult>;
        return {
          sessionId: String(data.sessionId ?? params.sessionId ?? ""),
          sessionFile: String(data.sessionFile ?? params.sessionFile),
          cwd: String(data.cwd ?? ""),
          messages: Array.isArray(data.messages) ? data.messages : [],
          total: typeof data.total === "number" ? data.total : 0,
          hasMore: Boolean(data.hasMore),
          ...(data.model ? { model: data.model } : {}),
          ...(data.thinkingLevel ? { thinkingLevel: data.thinkingLevel } : {}),
          ...(data.permissionMode ? { permissionMode: data.permissionMode } : {})
        };
      },

      paRemoteGetModels: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "get_models", {
          ...(params.cwd ? { cwd: params.cwd } : {})
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to get remote models"));
        const data = (res.data ?? {}) as Partial<PaRemoteModelsResult>;
        return {
          models: Array.isArray(data.models) ? data.models : [],
          ...(data.defaultProvider ? { defaultProvider: data.defaultProvider } : {}),
          ...(data.defaultModel ? { defaultModel: data.defaultModel } : {})
        };
      },

      paRemoteDispatch: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "dispatch_task", {
          prompt: String(params.prompt ?? "").trim(),
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
          ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
          ...(params.model ? { model: params.model } : {}),
          ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
          ...(params.streamingBehavior ? { streamingBehavior: params.streamingBehavior } : {})
        });
        if (res.queuedOffline) return { ok: true, queuedOffline: true } satisfies PaRemoteDispatchResult;
        if (!res.ok) return { ok: false, error: String(res.error ?? "Remote dispatch failed") };
        const data = (res.data ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
          ...(typeof data.sessionFile === "string" ? { sessionFile: data.sessionFile } : {}),
          ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
          ...(typeof data.warmHit === "boolean" ? { warmHit: data.warmHit } : {}),
          ...(typeof data.reused === "boolean" ? { reused: data.reused } : {})
        };
      },

      paRemoteAbort: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "abort_session", {
          sessionId: params.sessionId
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to abort remote session"));
        return { ok: true };
      },

      paRemoteSetControl: async (params: PaRemoteControlInput) => {
        const payload: Record<string, unknown> = { sessionId: params.sessionId };
        if (params.action === "set_mode") payload.permissionMode = params.permissionMode;
        else if (params.action === "set_model") {
          payload.provider = params.provider;
          payload.modelId = params.modelId;
        } else if (params.action === "set_thinking") {
          payload.thinkingLevel = params.thinkingLevel;
        }
        const res = await this.sendRemoteCommand(params.nodeId, params.action, payload);
        if (!res.ok) throw new Error(String(res.error ?? "Failed to update remote control"));
        const data = (res.data ?? {}) as Partial<PaRemoteControlResult>;
        return {
          ok: true,
          ...(typeof data.permissionMode === "string" ? { permissionMode: data.permissionMode } : {}),
          ...(typeof data.provider === "string" ? { provider: data.provider } : {}),
          ...(typeof data.modelId === "string" ? { modelId: data.modelId } : {}),
          ...(typeof data.thinkingLevel === "string" ? { thinkingLevel: data.thinkingLevel } : {})
        };
      },

      paRemoteResolveApproval: async (params: PaRemoteResolveApprovalInput) => {
        const res = await this.sendRemoteCommand(params.nodeId, "resolve_approval", {}, (cmdId) => ({
          type: "approve_action",
          cmdId,
          nodeId: params.nodeId,
          sessionId: params.sessionId,
          approvalId: params.approvalId,
          decision: params.decision,
          ...(params.responseValue !== undefined ? { responseValue: params.responseValue } : {})
        }));
        if (!res.ok) return { ok: false, error: String(res.error ?? "Failed to resolve approval") };
        return { ok: true };
      },

      paRemoteGetDiff: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "get_diff", {
          ...(params.cwd ? { cwd: params.cwd } : {})
        });
        const data = (res.data ?? {}) as Partial<PaRemoteDiffOverview>;
        if (!res.ok) {
          return {
            ok: false,
            status: data.status ?? "",
            diffStat: data.diffStat ?? "",
            files: Array.isArray(data.files) ? data.files : [],
            error: String(res.error ?? data.error ?? "Failed to get remote diff")
          };
        }
        return {
          ok: data.ok !== false,
          ...(typeof data.branch === "string" ? { branch: data.branch } : {}),
          status: String(data.status ?? ""),
          diffStat: String(data.diffStat ?? ""),
          files: Array.isArray(data.files) ? data.files : []
        };
      },

      paRemoteGetDiffFile: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "get_diff_file", {
          ...(params.cwd ? { cwd: params.cwd } : {}),
          filePath: params.filePath,
          ...(params.staged !== undefined ? { staged: Boolean(params.staged) } : {})
        });
        const data = (res.data ?? {}) as Partial<PaRemoteDiffFileResult>;
        if (!res.ok) {
          return {
            ok: false,
            filePath: String(data.filePath ?? params.filePath),
            patch: "",
            truncated: false,
            totalBytes: 0,
            error: String(res.error ?? data.error ?? "Failed to get remote diff file")
          };
        }
        return {
          ok: data.ok !== false,
          filePath: String(data.filePath ?? params.filePath),
          patch: String(data.patch ?? ""),
          truncated: Boolean(data.truncated),
          totalBytes: Number(data.totalBytes ?? 0)
        };
      },

      paRemoteListFiles: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "list_files", {
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.dirPath ? { dirPath: params.dirPath } : {}),
          ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {})
        });
        const data = (res.data ?? {}) as Partial<PaRemoteFilesListResult>;
        if (!res.ok) {
          return {
            ok: false,
            dirPath: String(data.dirPath ?? params.dirPath ?? ""),
            nodes: Array.isArray(data.nodes) ? data.nodes : [],
            error: String(res.error ?? data.error ?? "Failed to list remote files")
          };
        }
        return {
          ok: data.ok !== false,
          ...(typeof data.root === "string" ? { root: data.root } : {}),
          dirPath: String(data.dirPath ?? params.dirPath ?? ""),
          nodes: Array.isArray(data.nodes) ? data.nodes : [],
          ...(typeof data.truncated === "boolean" ? { truncated: data.truncated } : {})
        };
      },

      paRemoteReadFile: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "read_file", {
          ...(params.cwd ? { cwd: params.cwd } : {}),
          filePath: params.filePath
        });
        const data = (res.data ?? {}) as Partial<PaRemoteReadFileResult>;
        if (!res.ok) {
          return {
            ok: false,
            error: String(res.error ?? data.error ?? "Failed to read remote file")
          };
        }
        return {
          ok: data.ok !== false,
          ...(data.file ? { file: data.file } : {})
        };
      },

      paRemoteOfflineAction: async (params) => {
        if (this.connStatus !== "open") {
          throw new Error("PA Relay WebSocket is not connected");
        }
        const id = String(params.id ?? "").trim();
        const frameType = params.action === "flush" ? "flush_offline_item" : "drop_offline_item";
        const matchedItem = this.fleetState.offlineQueue.find((item) => item.id === id);
        const alreadyGone = !matchedItem;
        const waitPromise = alreadyGone
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const entry: OfflineWaiterEntry = {
                itemId: id,
                timer: setTimeout(() => {
                  this.offlineWaiters.delete(entry);
                  resolve();
                }, 1200),
                resolve
              };
              this.offlineWaiters.add(entry);
            });
        const targetNodeId = matchedItem?.nodeId ? String(matchedItem.nodeId).trim() : "";
        if (!this.sendWsFrame({ type: frameType, id, ...(targetNodeId ? { nodeId: targetNodeId } : {}) })) {
          throw new Error("Failed to send offline queue action");
        }
        await waitPromise;
        return { ok: true, fleet: this.buildStateSnapshot().fleet };
      },

      paRemoteDispatchStatus: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "dispatch_status", {
          cmdId: params.cmdId
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to query dispatch status"));
        const data = (res.data ?? {}) as Partial<PaDispatchStatusResult>;
        return {
          ok: true,
          cmdId: String(data.cmdId ?? params.cmdId),
          status: data.status ?? "unknown",
          ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
          ...(typeof data.turnId === "string" ? { turnId: data.turnId } : {}),
          ...(data.result ? { result: data.result } : {}),
          ...(typeof data.error === "string" ? { error: data.error } : {}),
          ...(typeof data.updatedAt === "string" ? { updatedAt: data.updatedAt } : {})
        };
      },

      paRemoteResumeSession: async (params) => {
        const res = await this.sendRemoteCommand(params.nodeId, "resume_session", {
          sessionId: params.sessionId,
          ...(params.streamId ? { streamId: params.streamId } : {}),
          ...(params.lastSeq !== undefined ? { lastSeq: params.lastSeq } : {})
        });
        if (!res.ok) throw new Error(String(res.error ?? "Failed to resume remote session"));
        const data = (res.data ?? {}) as Partial<PaResumeSessionResult>;
        return {
          ok: true,
          sessionId: String(data.sessionId ?? params.sessionId),
          streamId: String(data.streamId ?? params.streamId ?? ""),
          events: Array.isArray(data.events) ? data.events : [],
          ...(typeof data.snapshotRequired === "boolean"
            ? { snapshotRequired: data.snapshotRequired }
            : {}),
          ...(typeof data.lastSeq === "number" ? { lastSeq: data.lastSeq } : {})
        };
      },

      paPairCreate: async (params) => {
        const data = await this.httpJson<PaPairingTicket>(
          "/api/pair/create",
          "POST",
          { ...(params?.ttlMs ? { ttlMs: params.ttlMs } : {}) },
          true
        );
        const base = this.getRelayUrl();
        const rawUrl = typeof data.pairUrl === "string" ? data.pairUrl.trim() : "";
        const pairUrl =
          base && rawUrl.startsWith("#")
            ? `${base}/${rawUrl}`
            : base && rawUrl.startsWith("/")
              ? `${base}${rawUrl}`
              : rawUrl;
        return { ...data, pairUrl, relayUrl: base };
      },

      paPairClaim: async (params) => {
        await this.startPairClaim({
          pairCode: params.pairCode,
          deviceName: params.deviceName,
          relayUrl: params.relayUrl
        });
        const p = this.pendingPair;
        return {
          ok: true,
          pairId: p?.pairId ?? "",
          verifyCode: p?.verifyCode ?? "",
          expiresAt: p?.expiresAt ?? ""
        };
      },

      paPairApprove: async (params) =>
        this.httpJson<{ ok: boolean; device?: PaAuthorizedDevice }>(
          "/api/pair/approve",
          "POST",
          { pairId: params.pairId },
          true
        ),

      paPairReject: async (params) =>
        this.httpJson<{ ok: boolean }>("/api/pair/reject", "POST", { pairId: params.pairId }, true),

      paListDevices: async () => {
        const res = await this.httpJson<{
          devices?: PaAuthorizedDevice[];
          pendingPairs?: PaPendingPairRequest[];
        }>("/api/devices", "GET", undefined, true);
        return {
          devices: Array.isArray(res.devices) ? res.devices : [],
          pendingPairs: Array.isArray(res.pendingPairs) ? res.pendingPairs : []
        };
      },

      paRevokeDevice: async (params) =>
        this.httpJson<{ ok: boolean; deviceId: string }>(
          "/api/devices/revoke",
          "POST",
          { deviceId: params.deviceId },
          true
        ),

      paRtcSendSignal: async (params) => {
        const sent = this.sendWsFrame({
          type: "rtc_signal",
          connGen: params.connGen,
          targetDeviceId: params.targetDeviceId,
          ...(params.targetNodeId ? { targetNodeId: params.targetNodeId } : {}),
          signalType: params.signalType,
          payload: params.payload,
          expiresAt: params.expiresAt ?? Date.now() + 25_000
        });
        return { ok: sent };
      },

      paRtcInboundFrame: async () => ({ ok: true })
    };

    return {
      ...rpcStubs,
      ...overrides,
      isElectron: false,
      platform: this.platformLabel,
      onPtyData: () => () => {},
      onPtyExit: () => () => {},
      onAgentEvent: () => () => {},
      onPreviewEvent: () => () => {},
      onPaEvent: (handler) => {
        this.paListeners.add(handler);
        return () => {
          this.paListeners.delete(handler);
        };
      },
      onAppAction: () => () => {},
      openExternal: async (url) => {
        if (typeof window !== "undefined") {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      },
      systemFlashAttention: async () => {},
      systemReload: async () => {
        if (typeof window !== "undefined") window.location.reload();
        return { action: "reloaded" };
      }
    };
  }
}
