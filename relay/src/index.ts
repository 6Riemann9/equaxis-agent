import { DurableObject } from "cloudflare:workers";
import { buildPaManifestJson, buildPaPwaHtml } from "./pwa";

export interface Env {
  FLEET_RELAY: DurableObjectNamespace<FleetRelayDO>;
  RELAY_TOKEN?: string;
}

type StoredNodeRow = {
  node_id: string;
  name: string;
  platform: string;
  projects_json: string;
  snapshot_json: string;
  connected_at: string;
  last_seen_at: string;
};

type StoredOfflineRow = {
  id: string;
  node_id: string;
  action: string;
  payload_json: string;
  queued_at: string;
};

const APPROVAL_TTL_MS = 10 * 60_000;
const SAFE_NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/** 对令牌先做 SHA-256 摘要再执行恒定时间比对，避免长度与内容时序侧信道 */
async function timingSafeEqualToken(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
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
          connected_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS offline_queue (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          action TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          queued_at TEXT NOT NULL
        );
      `);
    });
  }

  private isNodeOnline(nodeId: string): boolean {
    return this.ctx.getWebSockets(`node:${nodeId}`).length > 0;
  }

  private buildFleetState() {
    const nodeRows = this.ctx.storage.sql.exec<StoredNodeRow>("SELECT * FROM nodes").toArray();
    const queueRows = this.ctx.storage.sql
      .exec<StoredOfflineRow>("SELECT * FROM offline_queue ORDER BY queued_at ASC LIMIT 100")
      .toArray();

    const nodes = nodeRows.map((row) => {
      let projects: unknown[] = [];
      let snapshot: Record<string, unknown> = {};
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
      return {
        nodeId: row.node_id,
        name: row.name,
        platform: row.platform,
        online: this.isNodeOnline(row.node_id),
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
        queuedAt: q.queued_at
      };
    });

    return { type: "fleet_state", nodes, offlineQueue };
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

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const token = this.env.RELAY_TOKEN ?? "";
    const reqToken = url.searchParams.get("token") ?? "";

    if (url.pathname === "/healthz") {
      const fleet = this.buildFleetState();
      return Response.json({
        ok: true,
        service: "equaxis-pa-relay",
        nodesOnline: fleet.nodes.filter((n) => n.online).length,
        nodesTotal: fleet.nodes.length,
        offlineQueued: fleet.offlineQueue.length
      });
    }

    if (!token || !(await timingSafeEqualToken(reqToken, token))) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    if (url.pathname === "/ws/node") {
      const nodeId = (url.searchParams.get("nodeId") ?? "").trim();
      if (!SAFE_NODE_ID_RE.test(nodeId)) {
        return new Response("Invalid nodeId", { status: 400 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      for (const old of this.ctx.getWebSockets(`node:${nodeId}`)) {
        try {
          old.close(1000, "Replaced by new connection");
        } catch {
          // catch-ok: 旧连接可能已关闭
        }
      }

      this.ctx.acceptWebSocket(server, [`node:${nodeId}`, "role:node"]);
      const now = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO nodes (node_id, name, platform, connected_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET connected_at = excluded.connected_at, last_seen_at = excluded.last_seen_at`,
        nodeId,
        nodeId,
        "unknown",
        now,
        now
      );
      this.broadcastClients(this.buildFleetState());
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/ws/client") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const clientId = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, ["client", "role:client", `client:${clientId}`]);
      server.send(JSON.stringify(this.buildFleetState()));
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not Found", { status: 404 });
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
    const nodeTag = tags.find((t) => t.startsWith("node:"));

    if (nodeTag) {
      const nodeId = nodeTag.slice(5);
      const now = new Date().toISOString();

      if (frame.type === "node_hello") {
        const name = String(frame.name ?? nodeId).slice(0, 64);
        const platform = String(frame.platform ?? "unknown").slice(0, 32);
        const projectsJson = JSON.stringify(Array.isArray(frame.projects) ? frame.projects.slice(0, 64) : []);
        this.ctx.storage.sql.exec(
          `INSERT INTO nodes (node_id, name, platform, projects_json, connected_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET
             name = excluded.name,
             platform = excluded.platform,
             projects_json = excluded.projects_json,
             last_seen_at = excluded.last_seen_at`,
          nodeId,
          name,
          platform,
          projectsJson,
          now,
          now
        );
        this.broadcastClients(this.buildFleetState());
        return;
      }

      if (frame.type === "node_snapshot") {
        this.ctx.storage.sql.exec(
          `UPDATE nodes SET snapshot_json = ?, last_seen_at = ? WHERE node_id = ?`,
          JSON.stringify(frame),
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

      if (frame.type === "cmd_result") {
        const out = { ...frame, nodeId };
        const targetClientId =
          typeof frame.requestClientId === "string" && frame.requestClientId.trim()
            ? frame.requestClientId.trim()
            : "";
        if (targetClientId) {
          this.sendToClient(targetClientId, out);
        } else {
          this.broadcastClients(out);
        }
      }
      return;
    }

    if (!tags.includes("client")) {
      return;
    }
    const clientTag = tags.find((t) => t.startsWith("client:"));
    const requestClientId = clientTag ? clientTag.slice(7) : "";

    // 来自手机/Web 客户端指令
    if (frame.type === "client_cmd") {
      const nodeId = String(frame.nodeId ?? "");
      const cmdId = String(frame.cmdId ?? `c_${Date.now().toString(36)}`);
      const action = String(frame.action ?? "");
      const payload = frame.payload && typeof frame.payload === "object" ? frame.payload : {};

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
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO offline_queue (id, node_id, action, payload_json, queued_at) VALUES (?, ?, ?, ?, ?)`,
          cmdId,
          nodeId,
          action,
          JSON.stringify(payload),
          new Date().toISOString()
        );
        this.broadcastClients(this.buildFleetState());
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
      const secret = this.env.RELAY_TOKEN ?? "";
      const nodeId = String(frame.nodeId ?? "");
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
      const cmdId = `app_${Date.now().toString(36)}`;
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
            ...(requestClientId ? { requestClientId } : {}),
            ok: false,
            error: `Node ${nodeId} is offline`
          })
        );
      }
      return;
    }

    if (frame.type === "flush_offline_item") {
      const id = String(frame.id ?? "");
      const rows = this.ctx.storage.sql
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
      if (this.sendToNode(row.node_id, { type: "cmd_dispatch", cmdId: row.id, action: row.action, payload })) {
        this.ctx.storage.sql.exec("DELETE FROM offline_queue WHERE id = ?", id);
        this.broadcastClients(this.buildFleetState());
      }
      return;
    }

    if (frame.type === "drop_offline_item") {
      this.ctx.storage.sql.exec("DELETE FROM offline_queue WHERE id = ?", String(frame.id ?? ""));
      this.broadcastClients(this.buildFleetState());
    }
  }

  async webSocketClose(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    if (tags.some((t) => t.startsWith("node:"))) {
      this.broadcastClients(this.buildFleetState());
    }
  }

  async webSocketError(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    if (tags.some((t) => t.startsWith("node:"))) {
      this.broadcastClients(this.buildFleetState());
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/manifest.webmanifest") {
      return new Response(buildPaManifestJson(), {
        headers: { "Content-Type": "application/manifest+json; charset=utf-8" }
      });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(buildPaPwaHtml(), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    // 锁定在亚太区域（新加坡 / 东京）运行，匹配国内开代理后的低延迟边缘落点
    const stub = env.FLEET_RELAY.get(env.FLEET_RELAY.idFromName("default"), { locationHint: "apac" });
    return stub.fetch(request);
  }
};
