import type {
  AgentEventsDeltaPayload,
  AgentStreamEvent,
  BackgroundTasksSnapshot,
  EquaxisDesktopApi,
  PaEventPayload,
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

function encodeBase64UrlUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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
  | {
      event: "agent.cursor_gap";
      payload: { latestCursor: number; oldestCursor: number; sessionId?: string };
    }
  | { event: "preview.event"; payload: PreviewServerState }
  | { event: "pa.event"; payload: PaEventPayload };

class WebSocketEventBus {
  private static readonly MAX_TRACKED_CURSORS = 2048;

  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private backoffMs = 400;
  private closedManually = false;
  private hasConnectedOnce = false;
  private lastEventCursor = 0;
  private reconnectedSinceCursor: number | null = null;
  private deliveredCursors = new Set<number>();
  private deliveredCursorOrder: number[] = [];
  private deltaRecoveryPromise: Promise<void> | null = null;
  private pendingGapBuffer: AgentStreamEvent[] = [];

  private ptyDataListeners = new Set<(ev: PtyDataEvent) => void>();
  private ptyExitListeners = new Set<(ev: PtyExitEvent) => void>();
  private agentListeners = new Set<(ev: AgentStreamEvent) => void>();
  private previewListeners = new Set<(ev: PreviewServerState) => void>();
  private paListeners = new Set<(ev: PaEventPayload) => void>();

  private emitAgentEvent(ev: AgentStreamEvent): void {
    for (const fn of this.agentListeners) fn(ev);
  }

  private dispatchWsReconnected(detail: unknown): void {
    if (typeof window !== "undefined") {
      const reconnectEv =
        typeof CustomEvent === "function"
          ? new CustomEvent("equaxis:ws-reconnected", { detail })
          : ({ type: "equaxis:ws-reconnected", detail } as unknown as Event);
      window.dispatchEvent(reconnectEv);
    }
  }

  private resetCursorTracking(nextCursor = 0): void {
    this.deliveredCursors.clear();
    this.deliveredCursorOrder.length = 0;
    this.pendingGapBuffer.length = 0;
    this.lastEventCursor = Math.max(0, Math.floor(nextCursor));
    this.reconnectedSinceCursor = null;
  }

  private markCursorDelivered(cursor: number): boolean {
    if (this.deliveredCursors.has(cursor)) return false;
    this.deliveredCursors.add(cursor);
    this.deliveredCursorOrder.push(cursor);
    if (this.deliveredCursorOrder.length > WebSocketEventBus.MAX_TRACKED_CURSORS) {
      const evicted = this.deliveredCursorOrder.shift();
      if (evicted !== undefined) {
        this.deliveredCursors.delete(evicted);
      }
    }
    if (cursor > this.lastEventCursor) {
      this.lastEventCursor = cursor;
    }
    return true;
  }

  private triggerDeltaRecovery(sinceCursor: number): void {
    if (this.deltaRecoveryPromise || this.closedManually) return;
    let promise: Promise<void> | null = null;
    promise = (async () => {
      let recoveryFailed = false;
      let cursorRewound = false;
      try {
        let nextSince = sinceCursor;
        let pages = 0;
        const MAX_PAGES = 8;
        while (!this.closedManually && pages < MAX_PAGES) {
          pages += 1;
          const delta = await httpGetJson<AgentEventsDeltaPayload & { cursorGap?: boolean }>(
            `/api/events/delta?since=${encodeURIComponent(String(nextSince))}`
          );
          if (this.closedManually) return;

          if (
            typeof delta?.latestCursor === "number" &&
            Number.isFinite(delta.latestCursor) &&
            delta.latestCursor < nextSince
          ) {
            // Bridge 重启导致游标回卷：重置本地去重与游标基准，并通知上层全量同步快照
            cursorRewound = true;
            this.resetCursorTracking(0);
            this.dispatchWsReconnected({
              latestCursor: delta.latestCursor,
              oldestCursor: delta.oldestCursor,
              cursorGap: true,
              cursorRewound: true
            });
            break;
          }

          const hasGap = Boolean(delta?.gap || delta?.cursorGap);
          if (hasGap) {
            this.dispatchWsReconnected({
              latestCursor: delta.latestCursor,
              oldestCursor: delta.oldestCursor,
              cursorGap: true
            });
          }

          const events = Array.isArray(delta?.events) ? [...delta.events] : [];
          events.sort((a, b) => (a.cursor ?? 0) - (b.cursor ?? 0));
          let highestPageCursor = nextSince;
          for (const item of events) {
            const c = item?.cursor;
            if (typeof c === "number" && Number.isInteger(c) && c > 0) {
              if (c > highestPageCursor) highestPageCursor = c;
              if (!this.deliveredCursors.has(c) && c > sinceCursor) {
                this.markCursorDelivered(c);
                this.emitAgentEvent(item);
              }
            } else {
              this.emitAgentEvent(item);
            }
          }

          if (!delta?.hasMore || events.length === 0 || highestPageCursor <= nextSince) {
            break;
          }
          nextSince = highestPageCursor;
        }
      } catch {
        // catch-ok: 增量事件补拉失败时不阻断后续实时 WebSocket 事件继续消费，但在收尾阶段兜底触发快照重同步
        recoveryFailed = true;
      } finally {
        if (!this.closedManually) {
          const buffered = this.pendingGapBuffer.splice(0, this.pendingGapBuffer.length);
          buffered.sort((a, b) => (a.cursor ?? 0) - (b.cursor ?? 0));
          let nextJumpSince: number | null = null;
          let triggeredFallbackSync = false;
          for (let i = 0; i < buffered.length; i += 1) {
            const item = buffered[i];
            const c = item?.cursor;
            if (typeof c === "number" && Number.isInteger(c) && c > 0) {
              if (this.deliveredCursors.has(c) || c <= this.lastEventCursor) {
                continue;
              }
              if (this.lastEventCursor > 0 && c > this.lastEventCursor + 1) {
                if (recoveryFailed || this.lastEventCursor <= sinceCursor) {
                  // 增量补拉失败或服务端未补齐缺口时，不再把缓冲事件死锁在队列中：先通知快照兜底并顺序放行最新实时事件
                  if (!triggeredFallbackSync && !cursorRewound) {
                    triggeredFallbackSync = true;
                    this.dispatchWsReconnected({
                      latestCursor: c,
                      oldestCursor: sinceCursor,
                      cursorGap: true,
                      ...(recoveryFailed ? { recoveryFailed: true } : {})
                    });
                  }
                  this.markCursorDelivered(c);
                  this.emitAgentEvent(item);
                  continue;
                }
                nextJumpSince = this.lastEventCursor;
                this.pendingGapBuffer.push(...buffered.slice(i));
                break;
              }
              this.markCursorDelivered(c);
              this.emitAgentEvent(item);
            } else {
              this.emitAgentEvent(item);
            }
          }
          if (recoveryFailed && !triggeredFallbackSync && !cursorRewound) {
            this.dispatchWsReconnected({
              latestCursor: this.lastEventCursor,
              oldestCursor: sinceCursor,
              cursorGap: true,
              recoveryFailed: true
            });
          }
          if (this.deltaRecoveryPromise === promise) {
            this.deltaRecoveryPromise = null;
          }
          if (nextJumpSince !== null && nextJumpSince > sinceCursor) {
            this.triggerDeltaRecovery(nextJumpSince);
          }
        } else {
          this.pendingGapBuffer.length = 0;
          if (this.deltaRecoveryPromise === promise) {
            this.deltaRecoveryPromise = null;
          }
        }
      }
    })();
    this.deltaRecoveryPromise = promise;
  }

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
    const wsUrl = `${proto}//${window.location.host}/ws`;
    const protocols = token
      ? ["equaxis.v1", `equaxis.auth.${encodeBase64UrlUtf8(token)}`]
      : undefined;

    try {
      const socket = protocols ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.backoffMs = 400;
        if (isReconnect && this.lastEventCursor > 0) {
          this.reconnectedSinceCursor = this.lastEventCursor;
          try {
            socket.send(
              JSON.stringify({
                type: "resume",
                since: this.lastEventCursor
              })
            );
          } catch {
            // catch-ok: 重连瞬间发送 resume 消息失败时由后续心跳或重连兜底
          }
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
            case "agent.event": {
              const ev = parsed.payload;
              const rawCursor = ev?.cursor;
              const hasValidPositiveIntCursor =
                typeof rawCursor === "number" && Number.isInteger(rawCursor) && rawCursor > 0;
              if (hasValidPositiveIntCursor) {
                // Bridge 重启后游标从 1 重新递增：重连后若收到严格小于重连前游标的新事件，立即复位游标并触发全量同步
                if (
                  this.reconnectedSinceCursor !== null &&
                  rawCursor < this.reconnectedSinceCursor
                ) {
                  this.resetCursorTracking(0);
                  this.dispatchWsReconnected({
                    latestCursor: rawCursor,
                    oldestCursor: rawCursor,
                    cursorGap: true,
                    cursorRewound: true
                  });
                } else if (
                  this.reconnectedSinceCursor !== null &&
                  rawCursor > this.reconnectedSinceCursor
                ) {
                  this.reconnectedSinceCursor = null;
                }
                if (this.deliveredCursors.has(rawCursor)) {
                  break;
                }
                if (this.deltaRecoveryPromise !== null) {
                  if (!this.pendingGapBuffer.some((b) => b.cursor === rawCursor)) {
                    this.pendingGapBuffer.push(ev);
                  }
                  break;
                }
                if (rawCursor <= this.lastEventCursor) {
                  break;
                }
                if (this.lastEventCursor > 0 && rawCursor > this.lastEventCursor + 1) {
                  const sinceCursor = this.lastEventCursor;
                  this.pendingGapBuffer.push(ev);
                  this.triggerDeltaRecovery(sinceCursor);
                  break;
                }
                this.markCursorDelivered(rawCursor);
              } else if (
                ev &&
                typeof rawCursor === "number" &&
                Number.isFinite(rawCursor)
              ) {
                if (rawCursor <= this.lastEventCursor) {
                  break;
                }
                this.lastEventCursor = rawCursor;
              } else if (this.deltaRecoveryPromise !== null) {
                this.pendingGapBuffer.push(ev);
                break;
              }
              this.emitAgentEvent(ev);
              break;
            }
            case "agent.cursor_gap": {
              const latest = parsed.payload?.latestCursor;
              const isRewound =
                typeof latest === "number" &&
                Number.isFinite(latest) &&
                latest < this.lastEventCursor;
              if (isRewound) {
                this.resetCursorTracking(latest);
              } else if (
                typeof latest === "number" &&
                Number.isFinite(latest) &&
                latest > this.lastEventCursor
              ) {
                this.lastEventCursor = latest;
                this.reconnectedSinceCursor = null;
              } else {
                this.reconnectedSinceCursor = null;
              }
              this.dispatchWsReconnected(
                isRewound ? { ...parsed.payload, cursorRewound: true } : parsed.payload
              );
              break;
            }
            case "preview.event":
              for (const fn of this.previewListeners) fn(parsed.payload);
              break;
            case "pa.event":
              for (const fn of this.paListeners) fn(parsed.payload);
              break;
          }
        } catch {
          // catch-ok: 忽略格式异常的 WebSocket 服务端帧，保持长连接存活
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

  onPaEvent(handler: (event: PaEventPayload) => void): () => void {
    this.paListeners.add(handler);
    this.ensureConnected();
    return () => {
      this.paListeners.delete(handler);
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
        // catch-ok: 销毁客户端时尽力关闭已有 WebSocket 连接
      }
      this.ws = null;
    }
    this.ptyDataListeners.clear();
    this.ptyExitListeners.clear();
    this.agentListeners.clear();
    this.previewListeners.clear();
    this.paListeners.clear();
    this.pendingGapBuffer.length = 0;
    this.deliveredCursors.clear();
    this.deliveredCursorOrder.length = 0;
    this.reconnectedSinceCursor = null;
    this.deltaRecoveryPromise = null;
  }
}

class RpcHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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
    throw new RpcHttpError(`RPC ${method} failed with HTTP ${res.status}`, res.status);
  }

  if (!res.ok || !data || !data.ok) {
    const errMsg = data && !data.ok && data.error ? data.error : `RPC ${method} failed (${res.status})`;
    throw new RpcHttpError(errMsg, res.status);
  }

  return data.result;
}

async function httpGetJson<T>(urlPath: string): Promise<T> {
  const token = readBridgeToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers["X-Equaxis-Token"] = token;
  }
  const res = await fetch(urlPath, { method: "GET", headers });
  if (!res.ok) {
    throw new RpcHttpError(`HTTP GET ${urlPath} failed (${res.status})`, res.status);
  }
  return (await res.json()) as T;
}

/**
 * 基于单源 RPC 注册表生成 HTTP Bridge 客户端方法映射，消除近百项手写包装方法，
 * 并为游标增量拉取与后台任务快照提供 GET REST 回退路径。
 */
function createHttpBridgeRpcApi(): DesktopRpcApi {
  const entries = DESKTOP_RPC_METHODS.map((method) => {
    if (method === "backgroundTasksSnapshot") {
      return [
        method,
        async (params?: { cwd?: string }) => {
          try {
            return await rpcCall<BackgroundTasksSnapshot>(method, params);
          } catch (err) {
            if (err instanceof RpcHttpError && err.status === 404) {
              const query = params?.cwd ? `?cwd=${encodeURIComponent(params.cwd)}` : "";
              return await httpGetJson<BackgroundTasksSnapshot>(`/api/background-tasks${query}`);
            }
            throw err;
          }
        }
      ];
    }
    if (method === "agentEventsDelta") {
      return [
        method,
        async (params?: { since?: number; sessionId?: string; limit?: number }) => {
          try {
            return await rpcCall<AgentEventsDeltaPayload>(method, params);
          } catch (err) {
            if (err instanceof RpcHttpError && err.status === 404) {
              const qs = new URLSearchParams();
              qs.set("since", String(Math.max(0, Math.floor(Number(params?.since ?? 0)))));
              if (params?.sessionId) qs.set("sessionId", params.sessionId);
              if (params?.limit) qs.set("limit", String(params.limit));
              return await httpGetJson<AgentEventsDeltaPayload>(`/api/events/delta?${qs.toString()}`);
            }
            throw err;
          }
        }
      ];
    }
    if (method === "backgroundApprovalResolve") {
      return [
        method,
        async (params: {
          approvalId: string;
          decision: "approve" | "deny";
          sessionId?: string;
          cwd?: string;
        }) => {
          try {
            return await rpcCall(method, params);
          } catch (err) {
            if (err instanceof RpcHttpError && err.status === 404 && params?.cwd) {
              const legacy = await rpcCall<{ ok: boolean }>("approvalsResolve", {
                cwd: params.cwd,
                id: params.approvalId,
                decision: params.decision
              });
              return {
                ok: Boolean(legacy.ok),
                approvalId: params.approvalId,
                decision: params.decision,
                ...(params.sessionId ? { sessionId: params.sessionId } : {}),
                source: "queue" as const
              };
            }
            throw err;
          }
        }
      ];
    }
    return [method, (params?: unknown) => rpcCall(method, params)];
  });
  return Object.fromEntries(entries) as DesktopRpcApi;
}

/** Web Bridge 模式调用桌面端独占原生能力时的标准错误码 */
export const WEB_BRIDGE_UNSUPPORTED_CODE = "WEB_BRIDGE_UNSUPPORTED" as const;

/** 构造 Web Bridge 不支持的原生能力显式错误对象 */
export function createWebBridgeUnsupportedError(capability: string): Error & { code: string } {
  const err = new Error(
    `${WEB_BRIDGE_UNSUPPORTED_CODE}: "${capability}" is only available in Electron desktop mode.`
  ) as Error & { code: string };
  err.code = WEB_BRIDGE_UNSUPPORTED_CODE;
  return err;
}

export function createHttpBridgeClient(): EquaxisDesktopApi {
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
    onPaEvent: (handler) => bus.onPaEvent(handler),
    onAppAction: () => () => {},

    openExternal: async (url: string) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    openPath: async () => {
      throw createWebBridgeUnsupportedError("openPath");
    },
    getPathForFile: (file: File) => {
      const legacyPath = (file as File & { path?: unknown }).path;
      return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : null;
    },
    systemFlashAttention: async () => {},
    systemReload: async () => {
      if (typeof window !== "undefined") window.location.reload();
      return { action: "reloaded" };
    },
    registerMcpSandboxDoc: async (html: string) => {
      const token = readBridgeToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/json"
      };
      if (token) {
        headers["X-Equaxis-Token"] = token;
      }
      const res = await fetch("/api/mcp-sandbox-doc", {
        method: "POST",
        headers,
        body: JSON.stringify({ html })
      });
      if (!res.ok) {
        throw new RpcHttpError(`HTTP POST /api/mcp-sandbox-doc failed (${res.status})`, res.status);
      }
      const data = (await res.json()) as { ok: boolean; url?: string; error?: string };
      if (!data.ok || !data.url) {
        throw new Error(data.error || "Failed to register MCP sandbox document");
      }
      return data.url;
    },
    clipboardReadText: async () => {
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        return String((await navigator.clipboard.readText()) ?? "");
      }
      throw createWebBridgeUnsupportedError("clipboardReadText");
    },
    clipboardWriteText: async (text: string) => {
      if (typeof text !== "string") {
        throw new Error("Clipboard text must be a string");
      }
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return;
      }
      throw createWebBridgeUnsupportedError("clipboardWriteText");
    }
  };
}

let cachedClient: EquaxisDesktopApi | null = null;
let cachedBus: WebSocketEventBus | null = null;

/** 在纯浏览器远控模式下注入自定义 client 传输层实现（不影响 Electron `window.equaxis`） */
export function setDesktopClient(client: EquaxisDesktopApi | null): void {
  if (cachedBus) {
    cachedBus.dispose();
    cachedBus = null;
  }
  cachedClient = client;
}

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

const windowPrimaryByApi = new WeakMap<object, boolean>();

function hasWindowScopeLaunchParams(search?: string): boolean {
  if (!search) return false;
  try {
    const params = new URLSearchParams(search);
    return Boolean(params.get("session")?.trim() || params.get("project")?.trim());
  } catch {
    // catch-ok: 查询串解析异常时按无显式作用域参数处理
    return false;
  }
}

/**
 * 同步更新或清除 Electron 窗口作用域，避免深链/子窗口切会话、建会话、分屏或切工作区后
 * 因仍绑定旧 sessionId / projectRoot 而永久收不到新会话的流式事件。
 */
export function syncDesktopWindowScope(
  api: Pick<EquaxisDesktopApi, "windowSetScope"> & { isElectron?: boolean },
  nextScope: { sessionId?: string | null; projectRoot?: string | null; clearSession?: boolean }
): void {
  const setScope = api?.windowSetScope;
  if (!api || typeof setScope !== "function" || api.isElectron === false) {
    return;
  }
  const search = typeof window !== "undefined" ? window.location?.search : "";
  const hasScopedLaunch = hasWindowScopeLaunchParams(search);
  const knownIsPrimary = windowPrimaryByApi.get(api as object);
  const targetSessionId = nextScope.clearSession ? "" : (nextScope.sessionId ?? "").trim();
  const targetProjectRoot = (nextScope.projectRoot ?? "").trim();

  const desiredPayload =
    knownIsPrimary === true || (!hasScopedLaunch && knownIsPrimary !== false)
      ? { sessionId: "", projectRoot: "" }
      : { sessionId: targetSessionId, projectRoot: targetProjectRoot };

  void Promise.resolve(setScope(desiredPayload))
    .then((summary) => {
      if (!summary || typeof summary.isPrimary !== "boolean") return;
      windowPrimaryByApi.set(api as object, summary.isPrimary);
      if (summary.isPrimary && (desiredPayload.sessionId || desiredPayload.projectRoot)) {
        void Promise.resolve(setScope({ sessionId: "", projectRoot: "" })).catch(() => undefined);
      } else if (
        !summary.isPrimary &&
        !desiredPayload.sessionId &&
        !desiredPayload.projectRoot &&
        (targetSessionId || targetProjectRoot)
      ) {
        void Promise.resolve(
          setScope({ sessionId: targetSessionId, projectRoot: targetProjectRoot })
        ).catch(() => undefined);
      }
    })
    .catch(() => undefined);
}
