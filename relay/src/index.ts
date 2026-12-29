import { DurableObject } from "cloudflare:workers";
import {
  PA_APPROVAL_TTL_MS as APPROVAL_TTL_MS,
  PA_MAX_JSON_BODY_BYTES as MAX_JSON_BODY_BYTES,
  PA_MAX_OFFLINE_QUEUE_GLOBAL as MAX_OFFLINE_QUEUE_GLOBAL,
  PA_MAX_OFFLINE_QUEUE_PER_NODE as MAX_OFFLINE_QUEUE_PER_NODE,
  PA_SAFE_NODE_ID_RE as SAFE_NODE_ID_RE,
  PA_SECURITY_HEADERS as SECURITY_HEADERS,
  canActAsPaNodeRole,
  canManagePaFleet as canManageFleetDevices,
  normalizePaCmdId,
  normalizePaNodeSnapshot,
  normalizePaProjects,
  toPublicPaRelayError as toPublicRelayError,
  validateClientWsAuthorization,
  validateNodeWsAuthorization
} from "../../packages/protocol/pa-relay-security.mjs";
import {
  PA_RELAY_CAPABILITIES,
  approveCloudPairTicket,
  authorizeCloudCredential,
  claimCloudPairTicket,
  createCloudPairTicket,
  getCloudNodeApprovalSecret,
  initPairingTables,
  listCloudDevices,
  listCloudPendingPairs,
  readAndConsumeCloudPairStatus,
  rejectCloudPairTicket,
  revokeCloudDevice
} from "./pairing";
import {
  PA_PWA_ASSET_VERSION,
  buildPaManifestJson,
  buildPaPwaCss,
  buildPaPwaHtml,
  buildPaPwaJs,
  buildPaServiceWorkerJs
} from "./pwa";
import {
  handleCloudPersonalClientFrame,
  handleCloudPersonalNodeFrame,
  initCloudPersonalSyncTables,
  listCloudPersonalAccessState,
  revokeCloudPersonalAccess,
  setCloudPersonalAccess
} from "./personal-sync";

export interface Env {
  FLEET_RELAY: DurableObjectNamespace<FleetRelayDO>;
  RELAY_TOKEN?: string;
  ASSETS?: Fetcher;
}

type StoredNodeRow = {
  node_id: string;
  name: string;
  platform: string;
  projects_json: string;
  snapshot_json: string;
  capabilities_json?: string;
  device_id?: string;
  connected_at: string;
  last_seen_at: string;
};

type StoredOfflineRow = {
  id: string;
  node_id: string;
  action: string;
  payload_json: string;
  status?: string;
  request_client_id?: string;
  queued_at: string;
};

function stableCanonicalJson(value: unknown): string {
  const sortVal = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(sortVal);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const child = (v as Record<string, unknown>)[k];
      if (child !== undefined) out[k] = sortVal(child);
    }
    return out;
  };
  return JSON.stringify(sortVal(value));
}

/** 使用 Web Crypto API 为高危审批动作生成防伪造 HMAC-SHA256 签名（支持可选 responseValue） */
async function signApprovalWebCrypto(
  secret: string,
  params: {
    nodeId: string;
    sessionId: string;
    approvalId: string;
    decision: string;
    exp: number;
    responseValue?: string;
  }
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const base = `${params.nodeId}|${params.sessionId}|${params.approvalId}|${params.decision}|${params.exp}`;
  let payload = base;
  if (typeof params.responseValue === "string" && params.responseValue.length > 0) {
    const rvHashBuf = await crypto.subtle.digest("SHA-256", enc.encode(params.responseValue));
    const rvHashHex = [...new Uint8Array(rvHashBuf)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    payload = `${base}|${rvHashHex}`;
  }
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function extractRequestToken(url: URL, headers: Headers): string {
  const qTok = url.searchParams.get("token")?.trim();
  if (qTok) return qTok;
  const auth = headers.get("Authorization")?.trim() ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m?.[1]) return m[1].trim();
  const xTok = headers.get("X-Equaxis-Token")?.trim();
  return xTok || "";
}

function jsonNoStore(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS
    }
  });
}

const CLIENT_ONLY_FRAME_TYPES = new Set([
  "client_cmd",
  "approve_action",
  "flush_offline_item",
  "drop_offline_item"
]);
const CLIENT_RTC_SIGNAL_TYPES = new Set(["offer", "candidate", "bye"]);
const NODE_RTC_SIGNAL_TYPES = new Set(["answer", "candidate", "bye"]);
const PA_PWA_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor() {
    super("payload_too_large");
    this.name = "PayloadTooLargeError";
  }
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers
  });
}

function jsonErrorResponse(err: unknown): Response {
  if (err instanceof PayloadTooLargeError) {
    return jsonNoStore({ ok: false, error: "payload_too_large" }, 413);
  }
  return jsonNoStore({ ok: false, error: toPublicRelayError(err) }, 400);
}

async function readJsonRequest(request: Request): Promise<Record<string, unknown>> {
  const contentLengthRaw = request.headers.get("Content-Length");
  if (contentLengthRaw !== null) {
    const declared = Number.parseInt(contentLengthRaw.trim(), 10);
    if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
  }
  let text: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => {
            // catch-ok: 超限中止读取流时忽略底层取消异常
          });
          throw new PayloadTooLargeError();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_JSON_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    text = new TextDecoder().decode(buf);
  }
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/**
 * 锁定在亚太区 (locationHint: "apac") 的多机舰队状态协调 Durable Object。
 * 采用 SQLite 持久化影子状态 + WebSocket Hibernation API 实现空闲 0 计算费用保活。
 */
export class FleetRelayDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS nodes (
          node_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          platform TEXT NOT NULL,
          projects_json TEXT NOT NULL DEFAULT '[]',
          snapshot_json TEXT NOT NULL DEFAULT '{}',
          capabilities_json TEXT NOT NULL DEFAULT '[]',
          device_id TEXT,
          connected_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS offline_queue (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          action TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          request_client_id TEXT NOT NULL DEFAULT '',
          queued_at TEXT NOT NULL
        );
      `);
      for (const alterSql of [
        "ALTER TABLE nodes ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]'",
        "ALTER TABLE nodes ADD COLUMN device_id TEXT",
        "ALTER TABLE offline_queue ADD COLUMN status TEXT NOT NULL DEFAULT 'queued'",
        "ALTER TABLE offline_queue ADD COLUMN request_client_id TEXT NOT NULL DEFAULT ''"
      ]) {
        try {
          this.ctx.storage.sql.exec(alterSql);
        } catch {
          // catch-ok: 旧版 Durable Object 表补列幂等升级，列已存在时忽略
        }
      }
      initPairingTables(this.ctx.storage.sql);
      initCloudPersonalSyncTables(this.ctx.storage.sql);
    });
  }

  private getPersonalSyncCallbacks() {
    return {
      sendToNode: (nodeId: string, frame: unknown) => this.sendToNode(nodeId, frame),
      getClientSockets: () =>
        this.ctx.getWebSockets("client").map((ws) => ({ ws, tags: this.ctx.getTags(ws) }))
    };
  }

  private isNodeOnline(nodeId: string): boolean {
    return this.ctx.getWebSockets(`node:${nodeId}`).length > 0;
  }

  private isDeviceOnline = (deviceId: string): boolean => {
    return this.ctx.getWebSockets(`device:${deviceId}`).length > 0;
  };

  private buildFleetState() {
    const nodeRows = this.ctx.storage.sql.exec<StoredNodeRow>("SELECT * FROM nodes").toArray();
    const queueRows = this.ctx.storage.sql
      .exec<StoredOfflineRow>("SELECT * FROM offline_queue ORDER BY queued_at ASC LIMIT 100")
      .toArray();

    const nodes = nodeRows.map((row) => {
      let projects: unknown[] = [];
      let snapshot: Record<string, unknown> = {};
      let capabilities: string[] = [];
      try {
        projects = JSON.parse(row.projects_json);
      } catch {
        // catch-ok: SQLite 中历史损坏 JSON 回退为空数组
      }
      try {
        snapshot = JSON.parse(row.snapshot_json);
      } catch {
        // catch-ok: SQLite 中历史损坏快照回退为空对象
      }
      try {
        const parsedCaps = JSON.parse(row.capabilities_json ?? "[]");
        if (Array.isArray(parsedCaps)) capabilities = parsedCaps.map(String);
      } catch {
        // catch-ok: 损坏能力字段回退为空列表
      }
      return {
        nodeId: row.node_id,
        name: row.name,
        platform: row.platform,
        online: this.isNodeOnline(row.node_id),
        capabilities,
        deviceId: row.device_id || row.node_id,
        connectedAt: row.connected_at,
        lastSeenAt: row.last_seen_at,
        projects,
        runningCount: Number(snapshot.runningCount ?? 0),
        pendingApprovalCount: Number(snapshot.pendingApprovalCount ?? 0),
        warmPool: snapshot.warmPool ?? { ready: false, warming: false, hits: 0, misses: 0 },
        sessions: Array.isArray(snapshot.sessions) ? snapshot.sessions : [],
        pendingApprovals: Array.isArray(snapshot.pendingApprovals) ? snapshot.pendingApprovals : []
      };
    });

    const offlineQueue = queueRows.map((q) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(q.payload_json);
      } catch {
        // catch-ok: 损坏的离线载荷安全置空
      }
      return {
        id: q.id,
        nodeId: q.node_id,
        action: q.action,
        payload,
        status: q.status === "delivering" ? "delivering" : "queued",
        queuedAt: q.queued_at
      };
    });

    return {
      type: "fleet_state",
      relayCapabilities: [...PA_RELAY_CAPABILITIES],
      pendingPairs: listCloudPendingPairs(this.ctx.storage.sql),
      devices: listCloudDevices(this.ctx.storage.sql, this.isDeviceOnline),
      nodes,
      offlineQueue
    };
  }

  private broadcastClients(frame: unknown) {
    const raw = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets("client")) {
      try {
        ws.send(raw);
      } catch {
        // catch-ok: 客户端已休眠断线时交由 webSocketClose 回收
      }
    }
  }

  private broadcastNodes(frame: unknown, predicate?: (tags: string[]) => boolean) {
    const raw = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets("role:node")) {
      if (predicate && !predicate(this.ctx.getTags(ws))) continue;
      try {
        ws.send(raw);
      } catch {
        // catch-ok: 节点已休眠断线时交由 webSocketClose 回收
      }
    }
  }

  private sendToClient(clientId: string, frame: unknown): boolean {
    if (!clientId) return false;
    const sockets = this.ctx.getWebSockets(`client:${clientId}`);
    if (sockets.length === 0) return false;
    const raw = JSON.stringify(frame);
    let sent = false;
    for (const ws of sockets) {
      try {
        ws.send(raw);
        sent = true;
      } catch {
        // catch-ok: 客户端已休眠断线时交由 webSocketClose 回收
      }
    }
    return sent;
  }

  private sendToDeviceWithRole(deviceId: string, roleTag: "role:node" | "role:client", frame: unknown): boolean {
    if (!deviceId) return false;
    const sockets = this.ctx.getWebSockets(`device:${deviceId}`);
    if (sockets.length === 0) return false;
    const raw = JSON.stringify(frame);
    let sent = false;
    for (const ws of sockets) {
      if (!this.ctx.getTags(ws).includes(roleTag)) continue;
      try {
        ws.send(raw);
        sent = true;
      } catch {
        // catch-ok: 目标设备连接已关闭时交由后续清理
      }
    }
    return sent;
  }

  private hasDeviceSocketWithRole(deviceId: string, roleTag: "role:node" | "role:client"): boolean {
    if (!deviceId) return false;
    return this.ctx.getWebSockets(`device:${deviceId}`).some((ws) => this.ctx.getTags(ws).includes(roleTag));
  }

  private sendToNode(nodeId: string, frame: unknown): boolean {
    const sockets = this.ctx.getWebSockets(`node:${nodeId}`);
    if (sockets.length === 0) return false;
    const raw = JSON.stringify(frame);
    let sent = false;
    for (const ws of sockets) {
      try {
        ws.send(raw);
        sent = true;
      } catch {
        // catch-ok: 忽略失效节点句柄
      }
    }
    return sent;
  }

  private closeRevokedSockets(deviceId: string) {
    for (const ws of [...this.ctx.getWebSockets(`device:${deviceId}`), ...this.ctx.getWebSockets(`node:${deviceId}`)]) {
      try {
        ws.close(1008, "Device revoked");
      } catch {
        // catch-ok: 已关闭连接忽略
      }
    }
  }

  private settleOfflineByAck(nodeId: string, cmdId: string): void {
    if (!nodeId || !cmdId) return;
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM offline_queue WHERE id = ? AND node_id = ?", cmdId, nodeId)
      .toArray();
    if (existing.length === 0) return;
    this.ctx.storage.sql.exec("DELETE FROM offline_queue WHERE id = ? AND node_id = ?", cmdId, nodeId);
    this.broadcastClients(this.buildFleetState());
  }

  private ensureNodePlaceholder(device: {
    deviceId: string;
    name: string;
    platform: string;
    createdAt: string;
  }) {
    this.ctx.storage.sql.exec(
      `INSERT INTO nodes (node_id, name, platform, device_id, connected_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO NOTHING`,
      device.deviceId,
      device.name,
      device.platform || "unknown",
      device.deviceId,
      device.createdAt,
      device.createdAt
    );
  }

  private relayRtcSignal(senderWs: WebSocket, senderDeviceId: string, frame: Record<string, unknown>) {
    const tags = this.ctx.getTags(senderWs);
    const senderRole = tags.includes("role:node")
      ? "node"
      : tags.includes("role:client")
        ? "client"
        : "";
    const connGen = String(frame.connGen ?? "");
    const targetDeviceId = String(frame.targetDeviceId ?? "").trim();
    const targetNodeId = String(frame.targetNodeId ?? "").trim();
    const signalType = String(frame.signalType ?? "").trim();
    const expiresAt = Number(frame.expiresAt ?? 0);

    const sendErr = (reason: string) => {
      senderWs.send(JSON.stringify({ type: "rtc_signal_error", connGen, reason }));
    };

    if (senderRole === "client") {
      if (!CLIENT_RTC_SIGNAL_TYPES.has(signalType)) {
        sendErr("forbidden_node_role");
        return;
      }
    } else if (senderRole === "node") {
      if (!NODE_RTC_SIGNAL_TYPES.has(signalType) || targetNodeId) {
        sendErr("forbidden_node_role");
        return;
      }
    } else {
      sendErr("forbidden_node_role");
      return;
    }

    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      sendErr("expired");
      return;
    }

    const revoked = new Set(
      listCloudDevices(this.ctx.storage.sql, this.isDeviceOnline)
        .filter((d) => d.revokedAt)
        .map((d) => d.deviceId)
    );
    if ((targetDeviceId && revoked.has(targetDeviceId)) || (targetNodeId && revoked.has(targetNodeId))) {
      sendErr("target_revoked");
      return;
    }

    const out = {
      type: "rtc_signal",
      connGen,
      fromDeviceId: senderDeviceId,
      targetDeviceId: targetDeviceId || targetNodeId,
      ...(targetNodeId ? { targetNodeId } : {}),
      signalType,
      payload: frame.payload ?? null,
      expiresAt
    };

    let delivered = false;
    if (senderRole === "client") {
      if (targetDeviceId) delivered = this.sendToDeviceWithRole(targetDeviceId, "role:node", out);
      if (!delivered && targetNodeId) delivered = this.sendToNode(targetNodeId, out);
      if (
        !delivered &&
        targetDeviceId &&
        !targetNodeId &&
        this.hasDeviceSocketWithRole(targetDeviceId, "role:client")
      ) {
        sendErr("forbidden_node_role");
        return;
      }
    } else {
      if (targetDeviceId) delivered = this.sendToDeviceWithRole(targetDeviceId, "role:client", out);
      if (!delivered && targetDeviceId && this.hasDeviceSocketWithRole(targetDeviceId, "role:node")) {
        sendErr("forbidden_node_role");
        return;
      }
    }
    if (!delivered) {
      sendErr("target_unavailable");
    }
  }

  private async handleControlFrame(
    ws: WebSocket,
    senderDeviceId: string,
    frame: Record<string, unknown>
  ): Promise<boolean> {
    const cmdId = String(frame.cmdId ?? "");
    const replyCtl = (ok: boolean, data?: unknown, error?: string) => {
      if (!cmdId) return;
      ws.send(
        JSON.stringify({
          type: "cmd_result",
          cmdId,
          action: frame.type,
          ok,
          ...(data !== undefined ? { data } : {}),
          ...(error ? { error } : {})
        })
      );
    };

    const tags = this.ctx.getTags(ws);
    const canManage =
      tags.includes("auth:master") ||
      tags.includes("auth:client") ||
      tags.includes("auth:desktop");
    const requireManager = (): boolean => {
      if (canManage) return true;
      replyCtl(false, undefined, "forbidden_node_role");
      return false;
    };

    if (frame.type === "pair_create") {
      if (!requireManager()) return true;
      const ticket = createCloudPairTicket(this.ctx.storage.sql, {
        ttlMs: frame.ttlMs,
        createdByDeviceId: senderDeviceId
      });
      replyCtl(true, ticket);
      return true;
    }

    if (frame.type === "pair_approve") {
      if (!requireManager()) return true;
      const res = await approveCloudPairTicket(this.ctx.storage.sql, String(frame.pairId ?? ""));
      if (res.ok && res.device && canActAsPaNodeRole(res.device.role)) {
        this.ensureNodePlaceholder(res.device);
      }
      this.broadcastClients(this.buildFleetState());
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "pair_reject") {
      if (!requireManager()) return true;
      const res = rejectCloudPairTicket(this.ctx.storage.sql, String(frame.pairId ?? ""));
      this.broadcastClients(this.buildFleetState());
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "device_revoke") {
      if (!requireManager()) return true;
      const res = revokeCloudDevice(this.ctx.storage.sql, String(frame.deviceId ?? ""));
      if (res.ok && res.deviceId) {
        revokeCloudPersonalAccess(this.ctx.storage.sql, res.deviceId);
        this.closeRevokedSockets(res.deviceId);
        this.broadcastClients(this.buildFleetState());
      }
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "list_devices") {
      if (!requireManager()) return true;
      replyCtl(true, {
        devices: listCloudDevices(this.ctx.storage.sql, this.isDeviceOnline),
        pendingPairs: listCloudPendingPairs(this.ctx.storage.sql)
      });
      return true;
    }

    if (frame.type === "rtc_signal") {
      this.relayRtcSignal(ws, senderDeviceId, frame);
      return true;
    }

    return false;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const masterToken = this.env.RELAY_TOKEN ?? "";
    const reqToken = extractRequestToken(url, request.headers);

    if (url.pathname === "/healthz") {
      // 未鉴权健康探针严禁暴露在线节点数、离线队列数等内部舰队拓扑
      return jsonNoStore({
        ok: true,
        service: "equaxis-pa-relay",
        relayCapabilities: [...PA_RELAY_CAPABILITIES]
      });
    }

    if (url.pathname === "/api/pair/claim" && request.method === "POST") {
      try {
        const body = await readJsonRequest(request);
        const clientIp = request.headers.get("CF-Connecting-IP") ?? "";
        const claimed = await claimCloudPairTicket(this.ctx.storage.sql, body, { clientIp });
        if (!claimed.ok) {
          return jsonNoStore({ ok: false, error: claimed.error }, claimed.statusCode || 400);
        }
        this.broadcastClients(this.buildFleetState());
        const notice = { type: "pair_pending", request: claimed.request };
        this.broadcastClients(notice);
        this.broadcastNodes(
          notice,
          (tags) => tags.includes("auth:master") || tags.includes("auth:desktop")
        );
        return jsonNoStore({
          ok: true,
          pairId: claimed.pairId,
          status: claimed.status,
          verifyCode: claimed.verifyCode,
          claimSecret: claimed.claimSecret,
          expiresAt: claimed.expiresAt
        });
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (url.pathname === "/api/pair/status" && request.method === "GET") {
      const claimSecret =
        request.headers.get("X-Equaxis-Claim-Secret") ??
        url.searchParams.get("claimSecret") ??
        "";
      const st = await readAndConsumeCloudPairStatus(
        this.ctx.storage.sql,
        url.searchParams.get("pairId") ?? "",
        url.searchParams.get("deviceId") ?? "",
        claimSecret
      );
      return jsonNoStore(st, st.ok ? 200 : st.statusCode || 400);
    }

    const auth = await authorizeCloudCredential(this.ctx.storage.sql, masterToken, reqToken);
    if (!auth.ok) {
      return jsonNoStore({ ok: false, error: "Unauthorized" }, 401);
    }

    if (url.pathname === "/api/pair/create" && request.method === "POST") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      try {
        const body = await readJsonRequest(request);
        const ticket = createCloudPairTicket(this.ctx.storage.sql, {
          ttlMs: body.ttlMs,
          createdByDeviceId: auth.deviceId ?? (typeof body.createdByDeviceId === "string" ? body.createdByDeviceId : null)
        });
        return jsonNoStore({ ok: true, ...ticket });
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (url.pathname === "/api/pair/approve" && request.method === "POST") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      try {
        const body = await readJsonRequest(request);
        const approved = await approveCloudPairTicket(this.ctx.storage.sql, String(body.pairId ?? ""));
        if (!approved.ok) {
          return jsonNoStore({ ok: false, error: approved.error }, approved.statusCode || 400);
        }
        if (approved.device && canActAsPaNodeRole(approved.device.role)) {
          this.ensureNodePlaceholder(approved.device);
        }
        this.broadcastClients(this.buildFleetState());
        return jsonNoStore(approved);
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (url.pathname === "/api/pair/reject" && request.method === "POST") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      try {
        const body = await readJsonRequest(request);
        const rejected = rejectCloudPairTicket(this.ctx.storage.sql, String(body.pairId ?? ""));
        this.broadcastClients(this.buildFleetState());
        return jsonNoStore(rejected, rejected.ok ? 200 : rejected.statusCode || 400);
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (url.pathname === "/api/devices" && request.method === "GET") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      return jsonNoStore({
        ok: true,
        devices: listCloudDevices(this.ctx.storage.sql, this.isDeviceOnline),
        pendingPairs: listCloudPendingPairs(this.ctx.storage.sql)
      });
    }

    if (url.pathname === "/api/devices/revoke" && request.method === "POST") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      try {
        const body = await readJsonRequest(request);
        const revoked = revokeCloudDevice(this.ctx.storage.sql, String(body.deviceId ?? ""));
        if (!revoked.ok || !revoked.deviceId) {
          return jsonNoStore(revoked, revoked.statusCode || 404);
        }
        revokeCloudPersonalAccess(this.ctx.storage.sql, revoked.deviceId);
        this.closeRevokedSockets(revoked.deviceId);
        this.broadcastClients(this.buildFleetState());
        return jsonNoStore(revoked);
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (url.pathname === "/api/personal/access" && request.method === "GET") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      return jsonNoStore({ ok: true, ...listCloudPersonalAccessState(this.ctx.storage.sql) });
    }

    if (url.pathname === "/api/personal/access" && request.method === "POST") {
      if (!canManageFleetDevices(auth)) {
        return jsonNoStore({ ok: false, error: "forbidden_node_role" }, 403);
      }
      try {
        const body = await readJsonRequest(request);
        const result = setCloudPersonalAccess(this.ctx.storage.sql, {
          deviceId: body.deviceId,
          level: body.level,
          primaryNodeId: body.primaryNodeId
        });
        return jsonNoStore(result, result.ok ? 200 : result.statusCode);
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426, headers: SECURITY_HEADERS });
    }

    const authTag =
      auth.kind === "master"
        ? "auth:master"
        : auth.device?.role === "client"
          ? "auth:client"
          : auth.device?.role === "desktop"
            ? "auth:desktop"
            : "auth:node";

    if (url.pathname === "/ws/node") {
      const nodeCheck = validateNodeWsAuthorization(auth, url.searchParams.get("nodeId"));
      if (!nodeCheck.ok) {
        return new Response(nodeCheck.error, {
          status: nodeCheck.statusCode,
          headers: SECURITY_HEADERS
        });
      }
      const nodeId = nodeCheck.nodeId;

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      for (const old of this.ctx.getWebSockets(`node:${nodeId}`)) {
        try {
          old.close(1000, "Replaced by new connection");
        } catch {
          // catch-ok: 旧连接可能已关闭
        }
      }

      const deviceId = auth.deviceId || (url.searchParams.get("deviceId") ?? "").trim() || nodeId;
      this.ctx.acceptWebSocket(server, [`node:${nodeId}`, "role:node", `device:${deviceId}`, authTag]);
      const now = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO nodes (node_id, name, platform, device_id, connected_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           device_id = excluded.device_id,
           connected_at = excluded.connected_at,
           last_seen_at = excluded.last_seen_at`,
        nodeId,
        nodeId,
        "unknown",
        deviceId,
        now,
        now
      );
      this.broadcastClients(this.buildFleetState());
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/ws/client") {
      const clientCheck = validateClientWsAuthorization(auth);
      if (!clientCheck.ok) {
        return jsonNoStore({ ok: false, error: clientCheck.error }, clientCheck.statusCode);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const clientId = crypto.randomUUID();
      const deviceId = auth.deviceId || (url.searchParams.get("deviceId") ?? "").trim() || clientId;
      this.ctx.acceptWebSocket(server, ["client", "role:client", `client:${clientId}`, `device:${deviceId}`, authTag]);
      server.send(JSON.stringify(this.buildFleetState()));
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // catch-ok: 丢弃非法 JSON 帧防止状态异常
      return;
    }

    if (frame.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: frame.ts ?? Date.now() }));
      return;
    }

    const tags = this.ctx.getTags(ws);
    const deviceTag = tags.find((t) => t.startsWith("device:"));
    const nodeTag = tags.find((t) => t.startsWith("node:"));
    const clientTag = tags.find((t) => t.startsWith("client:"));
    const senderDeviceId =
      deviceTag?.slice(7) || nodeTag?.slice(5) || clientTag?.slice(7) || "";

    if (await this.handleControlFrame(ws, senderDeviceId, frame)) {
      return;
    }

    if (nodeTag) {
      const nodeId = nodeTag.slice(5);
      const now = new Date().toISOString();

      // 二次防御：禁止节点通道发送任何客户端控制/审批/离线队列帧
      if (CLIENT_ONLY_FRAME_TYPES.has(String(frame.type ?? ""))) {
        const cmdId = typeof frame.cmdId === "string" ? frame.cmdId.trim() : "";
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            ...(cmdId ? { cmdId } : {}),
            action: frame.type === "approve_action" ? "resolve_approval" : String(frame.action ?? frame.type ?? ""),
            ok: false,
            error: "forbidden_node_role"
          })
        );
        return;
      }

      if (frame.type === "node_hello") {
        const name = String(frame.name ?? nodeId).slice(0, 64);
        const platform = String(frame.platform ?? "unknown").slice(0, 32);
        const projectsJson = JSON.stringify(normalizePaProjects(frame.projects));
        const capabilitiesJson = JSON.stringify(
          Array.isArray(frame.capabilities) ? frame.capabilities.slice(0, 32).map(String) : []
        );
        // 已鉴权单设备节点（含 node / desktop）锁定其真实 deviceId，禁止通过 node_hello 伪造其他设备身份
        const deviceId = !tags.includes("auth:master")
          ? senderDeviceId || nodeId
          : typeof frame.deviceId === "string" && frame.deviceId.trim()
            ? frame.deviceId.trim()
            : senderDeviceId || nodeId;
        this.ctx.storage.sql.exec(
          `INSERT INTO nodes (node_id, name, platform, projects_json, capabilities_json, device_id, connected_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET
             name = excluded.name,
             platform = excluded.platform,
             projects_json = excluded.projects_json,
             capabilities_json = excluded.capabilities_json,
             device_id = excluded.device_id,
             last_seen_at = excluded.last_seen_at`,
          nodeId,
          name,
          platform,
          projectsJson,
          capabilitiesJson,
          deviceId,
          now,
          now
        );
        this.broadcastClients(this.buildFleetState());
        return;
      }

      if (handleCloudPersonalNodeFrame(this.ctx.storage.sql, nodeId, ws, frame, this.getPersonalSyncCallbacks())) {
        return;
      }

      if (frame.type === "node_snapshot") {
        const sanitizedSnapshot = normalizePaNodeSnapshot(frame, nodeId);
        this.ctx.storage.sql.exec(
          `UPDATE nodes SET snapshot_json = ?, last_seen_at = ? WHERE node_id = ?`,
          JSON.stringify(sanitizedSnapshot),
          now,
          nodeId
        );
        this.broadcastClients(this.buildFleetState());
        return;
      }

      if (frame.type === "node_events") {
        this.broadcastClients({ ...frame, nodeId });
        return;
      }

      if (frame.type === "dispatch_ack" || frame.type === "turn_bound") {
        if (frame.type === "dispatch_ack" && frame.stage === "received") {
          this.settleOfflineByAck(nodeId, String(frame.cmdId ?? ""));
        }
        const out = { ...frame, nodeId };
        const targetClientId =
          typeof frame.requestClientId === "string" && frame.requestClientId.trim()
            ? frame.requestClientId.trim()
            : "";
        const targetDeviceId =
          typeof frame.requestDeviceId === "string" && frame.requestDeviceId.trim()
            ? frame.requestDeviceId.trim()
            : "";
        if (targetClientId) this.sendToClient(targetClientId, out);
        else if (targetDeviceId) this.sendToDeviceWithRole(targetDeviceId, "role:client", out);
        else this.broadcastClients(out);
        return;
      }

      if (frame.type === "cmd_result") {
        this.settleOfflineByAck(nodeId, String(frame.cmdId ?? ""));
        const out = { ...frame, nodeId };
        const targetClientId =
          typeof frame.requestClientId === "string" && frame.requestClientId.trim()
            ? frame.requestClientId.trim()
            : "";
        const targetDeviceId =
          typeof frame.requestDeviceId === "string" && frame.requestDeviceId.trim()
            ? frame.requestDeviceId.trim()
            : "";
        if (targetClientId) this.sendToClient(targetClientId, out);
        else if (targetDeviceId) this.sendToDeviceWithRole(targetDeviceId, "role:client", out);
        else this.broadcastClients(out);
      }
      return;
    }

    if (!tags.includes("client")) return;
    const hasClientControlAuth =
      tags.includes("auth:master") ||
      tags.includes("auth:client") ||
      tags.includes("auth:desktop");
    if (!hasClientControlAuth) {
      if (CLIENT_ONLY_FRAME_TYPES.has(String(frame.type ?? ""))) {
        const cmdId = typeof frame.cmdId === "string" ? frame.cmdId.trim() : "";
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            ...(cmdId ? { cmdId } : {}),
            action: frame.type === "approve_action" ? "resolve_approval" : String(frame.action ?? frame.type ?? ""),
            ok: false,
            error: "forbidden_node_role"
          })
        );
      }
      return;
    }
    const requestClientId = clientTag ? clientTag.slice(7) : "";

    if (handleCloudPersonalClientFrame(this.ctx.storage.sql, ws, tags, frame, this.getPersonalSyncCallbacks())) {
      return;
    }

    if (frame.type === "client_cmd") {
      const nodeId = String(frame.nodeId ?? "").trim();
      const cmdId = normalizePaCmdId(frame.cmdId, {
        prefix: "c",
        randomSuffix: crypto.randomUUID().replace(/-/g, "").slice(0, 8)
      });
      const action = String(frame.action ?? "");
      const payload =
        frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
          ? (frame.payload as Record<string, unknown>)
          : {};

      if (
        this.sendToNode(nodeId, {
          type: "cmd_dispatch",
          cmdId,
          action,
          payload,
          ...(requestClientId ? { requestClientId } : {})
        })
      ) {
        return;
      }

      if (action === "dispatch_task" && SAFE_NODE_ID_RE.test(nodeId)) {
        const registeredNode = this.ctx.storage.sql
          .exec<{ node_id: string }>("SELECT node_id FROM nodes WHERE node_id = ?", nodeId)
          .toArray()[0];
        if (!registeredNode) {
          ws.send(
            JSON.stringify({
              type: "cmd_result",
              nodeId,
              cmdId,
              action,
              ...(requestClientId ? { requestClientId } : {}),
              ok: false,
              error: `Node ${nodeId} is not registered`
            })
          );
          return;
        }
        const payloadJson = JSON.stringify(payload);
        if (new TextEncoder().encode(payloadJson).byteLength > MAX_JSON_BODY_BYTES) {
          ws.send(
            JSON.stringify({
              type: "cmd_result",
              nodeId,
              cmdId,
              action,
              ...(requestClientId ? { requestClientId } : {}),
              ok: false,
              error: "payload_too_large"
            })
          );
          return;
        }
        const existingQueueRow = this.ctx.storage.sql
          .exec<{ id: string; node_id: string; action: string; payload_json: string }>(
            "SELECT id, node_id, action, payload_json FROM offline_queue WHERE id = ?",
            cmdId
          )
          .toArray()[0];
        if (existingQueueRow) {
          let payloadConflict = existingQueueRow.node_id !== nodeId || existingQueueRow.action !== action;
          if (!payloadConflict) {
            try {
              const prevPayload = JSON.parse(existingQueueRow.payload_json || "{}");
              payloadConflict = stableCanonicalJson(prevPayload) !== stableCanonicalJson(payload);
            } catch {
              // catch-ok: 旧载荷无法解析时按冲突保守拒收
              payloadConflict = true;
            }
          }
          if (payloadConflict) {
            ws.send(
              JSON.stringify({
                type: "cmd_result",
                nodeId,
                cmdId,
                action,
                ...(requestClientId ? { requestClientId } : {}),
                ok: false,
                error: "cmd_id_conflict"
              })
            );
            return;
          }
        }
        if (!existingQueueRow) {
          const totalCount =
            this.ctx.storage.sql
              .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM offline_queue")
              .toArray()[0]?.cnt ?? 0;
          const nodeCount =
            this.ctx.storage.sql
              .exec<{ cnt: number }>(
                "SELECT COUNT(*) AS cnt FROM offline_queue WHERE node_id = ?",
                nodeId
              )
              .toArray()[0]?.cnt ?? 0;
          if (totalCount >= MAX_OFFLINE_QUEUE_GLOBAL || nodeCount >= MAX_OFFLINE_QUEUE_PER_NODE) {
            ws.send(
              JSON.stringify({
                type: "cmd_result",
                nodeId,
                cmdId,
                action,
                ...(requestClientId ? { requestClientId } : {}),
                ok: false,
                error: "offline_queue_full"
              })
            );
            return;
          }
          this.ctx.storage.sql.exec(
            `INSERT INTO offline_queue (id, node_id, action, payload_json, status, request_client_id, queued_at)
             VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
            cmdId,
            nodeId,
            action,
            payloadJson,
            requestClientId,
            new Date().toISOString()
          );
          this.broadcastClients(this.buildFleetState());
        }
        ws.send(
          JSON.stringify({
            type: "dispatch_ack",
            cmdId,
            nodeId,
            stage: "queued",
            timestamp: new Date().toISOString()
          })
        );
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            nodeId,
            cmdId,
            action,
            ...(requestClientId ? { requestClientId } : {}),
            ok: true,
            queuedOffline: true
          })
        );
        return;
      }

      ws.send(
        JSON.stringify({
          type: "cmd_result",
          nodeId,
          cmdId,
          action,
          ...(requestClientId ? { requestClientId } : {}),
          ok: false,
          error: `Node ${nodeId} is offline`
        })
      );
      return;
    }

    if (frame.type === "approve_action") {
      const masterSecret = this.env.RELAY_TOKEN ?? "";
      const nodeId = String(frame.nodeId ?? "");
      const nodeRow = this.ctx.storage.sql
        .exec<{ device_id?: string | null }>("SELECT device_id FROM nodes WHERE node_id = ?", nodeId)
        .toArray()[0];
      const secret = getCloudNodeApprovalSecret(
        this.ctx.storage.sql,
        nodeRow?.device_id || nodeId,
        masterSecret
      );
      const sessionId = String(frame.sessionId ?? "");
      const approvalId = String(frame.approvalId ?? "");
      const decision = String(frame.decision ?? "");
      const responseValue = typeof frame.responseValue === "string" ? frame.responseValue : undefined;
      const exp = Date.now() + APPROVAL_TTL_MS;
      const sig = await signApprovalWebCrypto(secret, {
        nodeId,
        sessionId,
        approvalId,
        decision,
        exp,
        responseValue
      });
      const cmdId = normalizePaCmdId(frame.cmdId, {
        prefix: "app",
        randomSuffix: crypto.randomUUID().replace(/-/g, "").slice(0, 8)
      });
      const payload = {
        sessionId,
        approvalId,
        decision,
        ...(responseValue !== undefined ? { responseValue } : {}),
        exp,
        sig
      };
      if (
        !this.sendToNode(nodeId, {
          type: "cmd_dispatch",
          cmdId,
          action: "resolve_approval",
          payload,
          ...(requestClientId ? { requestClientId } : {})
        })
      ) {
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            nodeId,
            cmdId,
            action: "resolve_approval",
            ...(requestClientId ? { requestClientId } : {}) ,
            ok: false,
            error: `Node ${nodeId} is offline`
          })
        );
      }
      return;
    }

    if (frame.type === "flush_offline_item") {
      const id = String(frame.id ?? "");
      const targetNodeId = typeof frame.nodeId === "string" ? frame.nodeId.trim() : "";
      const rows = targetNodeId
        ? this.ctx.storage.sql
            .exec<StoredOfflineRow>(
              "SELECT * FROM offline_queue WHERE id = ? AND node_id = ?",
              id,
              targetNodeId
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<StoredOfflineRow>("SELECT * FROM offline_queue WHERE id = ?", id)
            .toArray();
      const row = rows[0];
      if (!row) return;
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        // catch-ok: 损坏载荷回退空对象
      }
      const nodeRow = this.ctx.storage.sql
        .exec<{ capabilities_json?: string }>("SELECT capabilities_json FROM nodes WHERE node_id = ?", row.node_id)
        .toArray()[0];
      let caps: string[] = [];
      try {
        const parsedCaps = JSON.parse(nodeRow?.capabilities_json ?? "[]");
        if (Array.isArray(parsedCaps)) caps = parsedCaps.map(String);
      } catch {
        // catch-ok: 忽略损坏能力列表
      }
      const supportsAckDelete = caps.includes("dispatch_ack_v1");

      if (
        this.sendToNode(row.node_id, {
          type: "cmd_dispatch",
          cmdId: row.id,
          action: row.action,
          payload,
          ...(requestClientId ? { requestClientId } : row.request_client_id ? { requestClientId: row.request_client_id } : {})
        })
      ) {
        if (supportsAckDelete) {
          this.ctx.storage.sql.exec(
            "UPDATE offline_queue SET status = 'delivering' WHERE id = ? AND node_id = ?",
            id,
            row.node_id
          );
        } else {
          this.ctx.storage.sql.exec(
            "DELETE FROM offline_queue WHERE id = ? AND node_id = ?",
            id,
            row.node_id
          );
        }
        this.broadcastClients(this.buildFleetState());
      }
      return;
    }

    if (frame.type === "drop_offline_item") {
      const id = String(frame.id ?? "");
      const targetNodeId = typeof frame.nodeId === "string" ? frame.nodeId.trim() : "";
      if (targetNodeId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM offline_queue WHERE id = ? AND node_id = ?",
          id,
          targetNodeId
        );
      } else {
        this.ctx.storage.sql.exec("DELETE FROM offline_queue WHERE id = ?", id);
      }
      this.broadcastClients(this.buildFleetState());
    }
  }

  async webSocketClose(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    if (tags.some((t) => t.startsWith("node:") || t.startsWith("device:"))) {
      this.broadcastClients(this.buildFleetState());
    }
  }

  async webSocketError(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    if (tags.some((t) => t.startsWith("node:") || t.startsWith("device:"))) {
      this.broadcastClients(this.buildFleetState());
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/manifest.webmanifest") {
      return new Response(buildPaManifestJson(), {
        headers: {
          "Content-Type": "application/manifest+json; charset=utf-8",
          ...SECURITY_HEADERS
        }
      });
    }
    if (url.pathname === "/sw.js") {
      return new Response(buildPaServiceWorkerJs(), {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          ...SECURITY_HEADERS
        }
      });
    }
    if (url.pathname === "/app.css") {
      const immutable = url.searchParams.get("v") === PA_PWA_ASSET_VERSION;
      return new Response(buildPaPwaCss(), {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
          ...SECURITY_HEADERS
        }
      });
    }
    if (url.pathname === "/app.js") {
      const immutable = url.searchParams.get("v") === PA_PWA_ASSET_VERSION;
      return new Response(buildPaPwaJs(), {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
          ...SECURITY_HEADERS
        }
      });
    }
    if (url.pathname === "/legacy") {
      return new Response(buildPaPwaHtml(), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Equaxis-Pwa": "legacy-deprecated",
          "Content-Security-Policy": PA_PWA_CSP,
          ...SECURITY_HEADERS
        }
      });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      if (env.ASSETS) {
        const assetRes = withSecurityHeaders(await env.ASSETS.fetch(request));
        const headers = new Headers(assetRes.headers);
        headers.set("Content-Security-Policy", PA_PWA_CSP);
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers
        });
      }
      return new Response(buildPaPwaHtml(), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Equaxis-Pwa": "legacy-deprecated",
          "Content-Security-Policy": PA_PWA_CSP,
          ...SECURITY_HEADERS
        }
      });
    }

    // 锁定在亚太区域（新加坡 / 东京）运行，匹配国内开代理后的低延迟边缘落点
    const stub = env.FLEET_RELAY.get(env.FLEET_RELAY.idFromName("default"), { locationHint: "apac" });
    return stub.fetch(request);
  }
};
