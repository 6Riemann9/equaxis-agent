import type { PaStreamEvent } from "@shared/protocol";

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

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface PendingRpcEntry {
  action: string;
  nodeId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export interface OfflineWaiterEntry {
  itemId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
}

export interface StreamCursorEntry {
  streamId: string;
  lastSeq: number;
}

export function normalizeHttpOrigin(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/\/+$/, "");
}

export function buildClientWsUrl(baseHttp: string, token: string, deviceId: string): string {
  const url = new URL(baseHttp);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws/client`;
  url.searchParams.set("token", token);
  if (deviceId) {
    url.searchParams.set("deviceId", deviceId);
  }
  return url.toString();
}

export function createRandomDeviceId(): string {
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function parseBootstrapUrlParams(rawHref: string): {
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

/** 按 (nodeId, sessionId) 维护有界游标并按 streamId + seq 单调去重（支持 streamId 轮换重置） */
export function dedupPaStreamEvents(
  cursors: Map<string, StreamCursorEntry>,
  nodeId: string,
  events: PaStreamEvent[]
): PaStreamEvent[] {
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
      const prev = cursors.get(key);
      if (prev && prev.streamId === streamId && seq <= prev.lastSeq) {
        continue;
      }
      cursors.delete(key);
      cursors.set(key, { streamId, lastSeq: seq });
      while (cursors.size > 256) {
        const oldest = cursors.keys().next().value;
        if (oldest === undefined) break;
        cursors.delete(oldest);
      }
    }
    out.push(ev);
  }
  return out;
}

/** 为 resume_session 返回的补帧事件补齐非空 sessionId，确保严格满足 PaStreamEvent 类型约束 */
export function normalizeResumedStreamEvents(
  rawEvents: PaStreamEvent[],
  fallbackSessionId: string
): PaStreamEvent[] {
  return rawEvents.map((ev) => {
    const rawSid = (ev as unknown as Record<string, unknown>).sessionId;
    const effectiveSid =
      typeof rawSid === "string" && rawSid.trim() ? rawSid : fallbackSessionId;
    return { ...ev, sessionId: effectiveSid } as PaStreamEvent;
  });
}
