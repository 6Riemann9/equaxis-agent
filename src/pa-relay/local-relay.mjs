import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  DEFAULT_APPROVAL_TTL_MS,
  SAFE_NODE_ID_RE,
  generateRelayToken,
  normalizeNodeHello,
  normalizeNodeSnapshot,
  safeParseJsonFrame,
  signApprovalAction
} from "./protocol.mjs";
import { buildPaManifestJson, buildPaPwaHtml } from "./pwa-html.mjs";
import { upgradeToWebSocket } from "./ws-server.mjs";

function timingEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = crypto.createHash("sha256").update(a, "utf8").digest();
  const bufB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 启动零三方依赖的本地 / 自托管 PA 多机中继服务器（支持 PWA 托管、WS 影子状态秒推、
 * 80ms 流式透传、确定性 HMAC 审批签发与离线节点任务队列持久化）。
 */
export async function startLocalPaRelay({
  host = "0.0.0.0",
  port = 30148,
  token = generateRelayToken(),
  stateFile = "",
  publicRelayUrl = ""
} = {}) {
  const nodes = new Map(); // nodeId -> { nodeId, name, platform, arch, hostname, projects, online, connectedAt, lastSeenAt, snapshot }
  const nodeSockets = new Map(); // nodeId -> ws
  const clientSockets = new Map(); // clientId -> ws
  const socketClientIds = new WeakMap(); // ws -> clientId
  const offlineQueue = [];

  const loadPersisted = () => {
    if (!stateFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (Array.isArray(parsed?.nodes)) {
        for (const n of parsed.nodes) {
          if (n?.nodeId) nodes.set(n.nodeId, { ...n, online: false });
        }
      }
      if (Array.isArray(parsed?.offlineQueue)) {
        for (const item of parsed.offlineQueue) {
          if (item?.id && item?.nodeId) offlineQueue.push(item);
        }
      }
    } catch {
      // catch-ok: 首次运行状态文件不存在时按空状态启动
    }
  };

  const persist = () => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const data = {
        nodes: [...nodes.values()],
        offlineQueue: offlineQueue.slice(0, 100)
      };
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, stateFile);
    } catch {
      // catch-ok: 磁盘状态保存失败不中断内存热转发
    }
  };

  loadPersisted();

  const buildFleetPayload = () => ({
    type: "fleet_state",
    nodes: [...nodes.values()].map((n) => ({
      nodeId: n.nodeId,
      name: n.name,
      platform: n.platform,
      online: Boolean(n.online),
      connectedAt: n.connectedAt,
      lastSeenAt: n.lastSeenAt,
      projects: n.projects ?? [],
      runningCount: n.snapshot?.runningCount ?? 0,
      pendingApprovalCount: n.snapshot?.pendingApprovalCount ?? 0,
      warmPool: n.snapshot?.warmPool ?? { ready: false, warming: false, hits: 0, misses: 0 },
      sessions: n.snapshot?.sessions ?? [],
      pendingApprovals: n.snapshot?.pendingApprovals ?? []
    })),
    offlineQueue: [...offlineQueue]
  });

  const broadcastToClients = (obj) => {
    const raw = JSON.stringify(obj);
    for (const [cid, ws] of [...clientSockets.entries()]) {
      if (ws.readyState === 1) ws.send(raw);
      else clientSockets.delete(cid);
    }
  };

  const sendToClient = (clientId, obj) => {
    if (!clientId) return false;
    const ws = clientSockets.get(clientId);
    if (!ws) return false;
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    clientSockets.delete(clientId);
    return false;
  };

  const broadcastFleet = () => broadcastToClients(buildFleetPayload());

  const handleNodeFrame = (nodeId, frame) => {
    const record = nodes.get(nodeId);
    if (!record) return;
    record.lastSeenAt = new Date().toISOString();

    if (frame.type === "node_hello") {
      const hello = normalizeNodeHello({ ...frame, nodeId });
      record.name = hello.name;
      record.platform = hello.platform;
      record.arch = hello.arch;
      record.hostname = hello.hostname;
      record.projects = hello.projects;
      record.connectedAt = hello.connectedAt;
      persist();
      broadcastFleet();
      return;
    }

    if (frame.type === "node_snapshot") {
      record.snapshot = normalizeNodeSnapshot({ ...frame, nodeId });
      broadcastFleet();
      return;
    }

    if (frame.type === "node_events") {
      broadcastToClients({ ...frame, nodeId });
      return;
    }

    if (frame.type === "cmd_result") {
      const out = { ...frame, nodeId };
      const targetClientId =
        typeof frame.requestClientId === "string" && frame.requestClientId.trim()
          ? frame.requestClientId.trim()
          : "";
      if (targetClientId) {
        sendToClient(targetClientId, out);
      } else {
        broadcastToClients(out);
      }
    }
  };

  const dispatchToNodeOrQueue = ({ nodeId, cmdId, action, payload, requestClientId }, clientWs) => {
    const nodeWs = nodeSockets.get(nodeId);
    if (nodeWs && nodeWs.readyState === 1) {
      nodeWs.send(
        JSON.stringify({
          type: "cmd_dispatch",
          cmdId,
          action,
          payload,
          ...(requestClientId ? { requestClientId } : {})
        })
      );
      return;
    }

    if (action === "dispatch_task" && nodes.has(nodeId)) {
      const entry = {
        id: cmdId || `oq_${Date.now().toString(36)}`,
        nodeId,
        action,
        payload,
        queuedAt: new Date().toISOString()
      };
      offlineQueue.push(entry);
      if (offlineQueue.length > 100) offlineQueue.shift();
      persist();
      broadcastFleet();
      clientWs?.send(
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

    clientWs?.send(
      JSON.stringify({
        type: "cmd_result",
        nodeId,
        cmdId,
        action,
        ...(requestClientId ? { requestClientId } : {}),
        ok: false,
        error: `节点 ${nodeId} 当前离线`
      })
    );
  };

  const handleClientFrame = (ws, frame) => {
    const requestClientId = socketClientIds.get(ws) ?? "";

    if (frame.type === "client_cmd") {
      dispatchToNodeOrQueue(
        {
          nodeId: String(frame.nodeId ?? ""),
          cmdId: String(frame.cmdId ?? `c_${Date.now().toString(36)}`),
          action: String(frame.action ?? ""),
          payload: frame.payload && typeof frame.payload === "object" ? frame.payload : {},
          requestClientId
        },
        ws
      );
      return;
    }

    if (frame.type === "approve_action") {
      const nodeId = String(frame.nodeId ?? "");
      const sessionId = String(frame.sessionId ?? "");
      const approvalId = String(frame.approvalId ?? "");
      const decision = String(frame.decision ?? "");
      const responseValue = typeof frame.responseValue === "string" ? frame.responseValue : undefined;
      const exp = Date.now() + DEFAULT_APPROVAL_TTL_MS;
      const sig = signApprovalAction(token, {
        nodeId,
        sessionId,
        approvalId,
        decision,
        exp,
        responseValue
      });
      dispatchToNodeOrQueue(
        {
          nodeId,
          cmdId: `app_${Date.now().toString(36)}`,
          action: "resolve_approval",
          payload: {
            sessionId,
            approvalId,
            decision,
            ...(responseValue !== undefined ? { responseValue } : {}),
            exp,
            sig
          },
          requestClientId
        },
        ws
      );
      return;
    }

    if (frame.type === "flush_offline_item") {
      const id = String(frame.id ?? "");
      const idx = offlineQueue.findIndex((x) => x.id === id);
      if (idx < 0) return;
      const item = offlineQueue[idx];
      const nodeWs = nodeSockets.get(item.nodeId);
      if (!nodeWs || nodeWs.readyState !== 1) return;
      offlineQueue.splice(idx, 1);
      persist();
      broadcastFleet();
      nodeWs.send(
        JSON.stringify({
          type: "cmd_dispatch",
          cmdId: item.id,
          action: item.action,
          payload: item.payload
        })
      );
      return;
    }

    if (frame.type === "drop_offline_item") {
      const id = String(frame.id ?? "");
      const idx = offlineQueue.findIndex((x) => x.id === id);
      if (idx >= 0) {
        offlineQueue.splice(idx, 1);
        persist();
        broadcastFleet();
      }
    }
  };

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (parsedUrl.pathname === "/healthz") {
      const nodesOnline = [...nodes.values()].filter((n) => n.online).length;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "equaxis-pa-relay",
          nodesOnline,
          nodesTotal: nodes.size,
          offlineQueued: offlineQueue.length
        })
      );
      return;
    }
    if (parsedUrl.pathname === "/manifest.webmanifest") {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8" });
      res.end(buildPaManifestJson());
      return;
    }
    if (parsedUrl.pathname === "/" || parsedUrl.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(buildPaPwaHtml({ defaultRelayUrl: publicRelayUrl }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });

  server.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const candidateToken = parsedUrl.searchParams.get("token") ?? "";
    if (!timingEqual(candidateToken, token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname === "/ws/node") {
      const nodeId = String(parsedUrl.searchParams.get("nodeId") ?? "").trim();
      if (!SAFE_NODE_ID_RE.test(nodeId)) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      const ws = upgradeToWebSocket(req, socket, head);
      if (!ws) return;

      const prev = nodeSockets.get(nodeId);
      if (prev && prev !== ws) prev.close(1000, "Replaced by new connection");
      nodeSockets.set(nodeId, ws);

      const existing = nodes.get(nodeId);
      nodes.set(nodeId, {
        nodeId,
        name: existing?.name || nodeId,
        platform: existing?.platform || "unknown",
        arch: existing?.arch || "",
        hostname: existing?.hostname || "",
        projects: existing?.projects ?? [],
        connectedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        online: true,
        snapshot: existing?.snapshot
      });
      broadcastFleet();

      ws.on("message", (raw) => {
        const frame = safeParseJsonFrame(raw);
        if (!frame) return;
        if (frame.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: frame.ts ?? Date.now() }));
          return;
        }
        handleNodeFrame(nodeId, frame);
      });

      ws.on("close", () => {
        if (nodeSockets.get(nodeId) === ws) {
          nodeSockets.delete(nodeId);
          const rec = nodes.get(nodeId);
          if (rec) {
            rec.online = false;
            rec.lastSeenAt = new Date().toISOString();
          }
          persist();
          broadcastFleet();
        }
      });
      return;
    }

    if (parsedUrl.pathname === "/ws/client") {
      const ws = upgradeToWebSocket(req, socket, head);
      if (!ws) return;
      const clientId = `c_${crypto.randomUUID()}`;
      clientSockets.set(clientId, ws);
      socketClientIds.set(ws, clientId);
      ws.send(JSON.stringify(buildFleetPayload()));
      ws.on("message", (raw) => {
        const frame = safeParseJsonFrame(raw);
        if (frame) handleClientFrame(ws, frame);
      });
      ws.on("close", () => {
        if (clientSockets.get(clientId) === ws) {
          clientSockets.delete(clientId);
        }
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const boundHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const baseUrl = `http://${boundHost}:${boundPort}`;

  const close = async () => {
    for (const ws of [...nodeSockets.values(), ...clientSockets.values()]) {
      ws.close(1000, "Server shutting down");
    }
    nodeSockets.clear();
    clientSockets.clear();
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    port: boundPort,
    host,
    token,
    baseUrl,
    getFleetState: buildFleetPayload,
    close
  };
}
