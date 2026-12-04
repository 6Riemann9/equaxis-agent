import type {
  AgentStreamEvent,
  EquaxisDesktopApi,
  PreviewServerState,
  PtyDataEvent,
  PtyExitEvent
} from "@shared/protocol";
import { DESKTOP_RPC_METHODS, type DesktopRpcApi } from "@shared/rpc/registry";

declare global {
  interface Window {
    equaxis?: EquaxisDesktopApi;
    __EQUAXIS_BRIDGE_TOKEN__?: string;
  }
}

function readBridgeToken(): string {
  if (typeof window !== "undefined" && typeof window.__EQUAXIS_BRIDGE_TOKEN__ === "string") {
    const winToken = window.__EQUAXIS_BRIDGE_TOKEN__.trim();
    if (winToken) return winToken;
  }
  if (typeof document !== "undefined") {
    const meta = document.querySelector('meta[name="equaxis-bridge-token"]');
    const content = meta?.getAttribute("content")?.trim();
    if (content) return content;
  }
  return "";
}

type RpcResponseEnvelope<T> =
  | { ok: true; result: T }
  | { ok: false; error?: string };

type WsServerFrame =
  | { event: "pty.data"; payload: PtyDataEvent }
  | { event: "pty.exit"; payload: PtyExitEvent }
  | { event: "agent.event"; payload: AgentStreamEvent }
  | { event: "preview.event"; payload: PreviewServerState };

class WebSocketEventBus {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private backoffMs = 400;
  private closedManually = false;
  private hasConnectedOnce = false;

  private ptyDataListeners = new Set<(ev: PtyDataEvent) => void>();
  private ptyExitListeners = new Set<(ev: PtyExitEvent) => void>();
  private agentListeners = new Set<(ev: AgentStreamEvent) => void>();
  private previewListeners = new Set<(ev: PreviewServerState) => void>();

  private ensureConnected() {
    if (typeof window === "undefined" || this.closedManually) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = readBridgeToken();
    const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : "";
    const wsUrl = `${proto}//${window.location.host}/ws${tokenQuery}`;

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.backoffMs = 400;
        if (isReconnect && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("equaxis:ws-reconnected"));
        }
      };

      socket.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as WsServerFrame;
          if (!parsed || typeof parsed !== "object") return;
          switch (parsed.event) {
            case "pty.data":
              for (const fn of this.ptyDataListeners) fn(parsed.payload);
              break;
            case "pty.exit":
              for (const fn of this.ptyExitListeners) fn(parsed.payload);
              break;
            case "agent.event":
              for (const fn of this.agentListeners) fn(parsed.payload);
              break;
            case "preview.event":
              for (const fn of this.previewListeners) fn(parsed.payload);
              break;
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        // onclose will trigger reconnect
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.closedManually || this.reconnectTimer !== null) return;
    const delay = Math.min(this.backoffMs, 6000);
    this.backoffMs = Math.min(this.backoffMs * 1.6, 6000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
  }

  onPtyData(listener: (event: PtyDataEvent) => void): () => void {
    this.ptyDataListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.ptyDataListeners.delete(listener);
    };
  }

  onPtyExit(listener: (event: PtyExitEvent) => void): () => void {
    this.ptyExitListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.ptyExitListeners.delete(listener);
    };
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.agentListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.agentListeners.delete(listener);
    };
  }

  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void {
    this.previewListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.previewListeners.delete(listener);
    };
  }

  dispose(): void {
    this.closedManually = true;
    if (this.reconnectTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.ptyDataListeners.clear();
    this.ptyExitListeners.clear();
    this.agentListeners.clear();
    this.previewListeners.clear();
  }
}

async function rpcCall<T>(method: string, params?: unknown): Promise<T> {
  const token = readBridgeToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json"
  };
  if (token) {
    headers["X-Equaxis-Token"] = token;
  }

  const res = await fetch("/api/rpc", {
    method: "POST",
    headers,
    body: JSON.stringify({ method, params })
  });

  let data: RpcResponseEnvelope<T> | null = null;
  try {
    data = (await res.json()) as RpcResponseEnvelope<T>;
  } catch {
    throw new Error(`RPC ${method} failed with HTTP ${res.status}`);
  }

  if (!res.ok || !data || !data.ok) {
    const errMsg = data && !data.ok && data.error ? data.error : `RPC ${method} failed (${res.status})`;
    throw new Error(errMsg);
  }

  return data.result;
}

/**
 * 基于单源 RPC 注册表生成 HTTP Bridge 客户端方法映射，消除近百项手写包装方法。
 */
function createHttpBridgeRpcApi(): DesktopRpcApi {
  const entries = DESKTOP_RPC_METHODS.map((method) => [
    method,
    (params?: unknown) => rpcCall(method, params)
  ]);
  return Object.fromEntries(entries) as DesktopRpcApi;
}

function createHttpBridgeClient(): EquaxisDesktopApi {
  const bus = new WebSocketEventBus();
  cachedBus?.dispose();
  cachedBus = bus;
  const detectedPlatform =
    typeof navigator !== "undefined" && /Win/i.test(navigator.platform)
      ? "win32"
      : typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
        ? "darwin"
        : "linux";

  return {
    isElectron: false,
    platform: detectedPlatform,
    ...createHttpBridgeRpcApi(),

    onPtyData: (listener) => bus.onPtyData(listener),
    onPtyExit: (listener) => bus.onPtyExit(listener),
    onAgentEvent: (listener) => bus.onAgentEvent(listener),
    onPreviewEvent: (listener) => bus.onPreviewEvent(listener),

    openExternal: async (url: string) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    openPath: async () => {},
    getPathForFile: (file: File) => {
      const legacyPath = (file as File & { path?: unknown }).path;
      return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : null;
    },
    systemFlashAttention: async () => {}
  };
}

let cachedClient: EquaxisDesktopApi | null = null;
let cachedBus: WebSocketEventBus | null = null;

export function getDesktopClient(): EquaxisDesktopApi {
  if (typeof window !== "undefined" && window.equaxis) {
    return window.equaxis;
  }
  if (!cachedClient) {
    cachedClient = createHttpBridgeClient();
  }
  return cachedClient;
}

export function disposeDesktopClient(): void {
  cachedBus?.dispose();
  cachedBus = null;
  cachedClient = null;
}

export function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64ToUtf8(base64: string): string {
  return new TextDecoder().decode(decodeBase64ToUint8Array(base64));
}
