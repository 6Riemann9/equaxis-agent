import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  PA_MAX_JSON_BODY_BYTES as MAX_JSON_BODY_BYTES,
  PA_MAX_OFFLINE_QUEUE_GLOBAL as MAX_OFFLINE_QUEUE_GLOBAL,
  PA_MAX_OFFLINE_QUEUE_PER_NODE as MAX_OFFLINE_QUEUE_PER_NODE,
  PA_SECURITY_HEADERS as SECURITY_HEADERS,
  canActAsPaNodeRole,
  canManagePaFleet as canManageFleetDevices,
  normalizePaCmdId,
  toPublicPaRelayError as toPublicRelayError,
  validateClientWsAuthorization,
  validateNodeWsAuthorization
} from "#protocol/pa-relay-security";
import {
  DEFAULT_APPROVAL_TTL_MS,
  PA_RELAY_CAPABILITIES,
  computeDispatchPayloadHash,
  generateRelayToken,
  normalizeNodeHello,
  normalizeNodeSnapshot,
  safeParseJsonFrame,
  signApprovalAction
} from "./protocol.mjs";
import { createLocalPairingStore } from "./pairing-store.mjs";
import { createLocalPersonalSyncHub } from "./personal-sync-hub.mjs";
import {
  PA_PWA_ASSET_VERSION,
  buildPaManifestJson,
  buildPaPwaCss,
  buildPaPwaHtml,
  buildPaPwaJs,
  buildPaServiceWorkerJs
} from "./pwa-html.mjs";
import { upgradeToWebSocket } from "./ws-server.mjs";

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

function sendJsonError(res, err) {
  if (err instanceof Error && (err.message === "Payload too large" || err.message === "payload_too_large")) {
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(413, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "close",
        ...SECURITY_HEADERS
      });
      res.end(JSON.stringify({ ok: false, error: "payload_too_large" }));
    }
    return;
  }
  sendJson(res, 400, { ok: false, error: toPublicRelayError(err) });
}

function extractCredential(parsedUrl, headers = {}) {
  const queryTok = parsedUrl.searchParams.get("token");
  if (typeof queryTok === "string" && queryTok.trim()) return queryTok.trim();
  const authHeader = headers.authorization ?? headers.Authorization;
  if (typeof authHeader === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (m?.[1]) return m[1].trim();
  }
  const xTok = headers["x-equaxis-token"] ?? headers["X-Equaxis-Token"];
  if (typeof xTok === "string" && xTok.trim()) return xTok.trim();
  return "";
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  const rawContentLen = req.headers?.["content-length"];
  const declaredLen =
    typeof rawContentLen === "string" ? Number.parseInt(rawContentLen, 10) : Number.NaN;
  if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES) {
    req.pause();
    return Promise.reject(new Error("Payload too large"));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.pause();
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        fail(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", fail);
  });
}

/**
 * 启动零三方依赖的本地 / 自托管 PA 多机中继服务器：
 * 支持 PWA 托管、WS 影子状态秒推、能力协商、一次性扫码/6位码设备配对、
 * 单设备独立凭证与吊销、HMAC 审批签发、离线节点确认删除与定向 WebRTC 信令。
 */
export async function startLocalPaRelay({
  host = "127.0.0.1",
  port = 30148,
  token = generateRelayToken(),
  stateFile = "",
  publicRelayUrl = ""
} = {}) {
  const nodes = new Map(); // nodeId -> record
  const nodeSockets = new Map(); // nodeId -> ws
  const clientSockets = new Map(); // clientId -> ws
  const deviceSockets = new Map(); // deviceId -> Set<ws>
  const socketMeta = new WeakMap(); // ws -> { role, clientId?, nodeId?, deviceId? }
  const offlineQueue = [];
  let initialDevices = [];
  let initialPersonalSync = null;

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
      if (Array.isArray(parsed?.devices)) {
        initialDevices = parsed.devices;
      }
      if (parsed?.personalSync && typeof parsed.personalSync === "object") {
        initialPersonalSync = parsed.personalSync;
      }
    } catch (err) {
      if (/** @type {{ code?: string } | null} */ (err)?.code !== "ENOENT") {
        console.error(
          "[pa-relay] Failed to load persisted relay state:",
          stateFile,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  };

  loadPersisted();

  let pairingStore;
  let personalSyncHub;
  const persist = () => {
    if (!stateFile) return true;
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      const data = {
        nodes: [...nodes.values()],
        offlineQueue: offlineQueue.slice(0, 100),
        devices: pairingStore ? pairingStore.exportDevices() : initialDevices,
        personalSync: personalSyncHub ? personalSyncHub.exportPersistedState() : initialPersonalSync
      };
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          fs.renameSync(tmp, stateFile);
          return true;
        } catch (renameErr) {
          const code = /** @type {{ code?: string } | null} */ (renameErr)?.code;
          if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY") && attempt < 2) {
            try {
              if (fs.statSync(stateFile).isDirectory()) throw renameErr;
            } catch (statErr) {
              if (statErr === renameErr) throw renameErr;
              // catch-ok: stateFile 不存在或不可 stat 时继续重试原子替换
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
            continue;
          }
          throw renameErr;
        }
      }
      return true;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // catch-ok: 清理持久化临时文件失败不影响外层错误上报
      }
      console.error(
        "[pa-relay] Failed to persist relay state:",
        stateFile,
        err instanceof Error ? err.message : String(err)
      );
      return false;
    }
  };

  const closeRevokedDeviceSockets = (deviceId) => {
    const devSet = deviceSockets.get(deviceId);
    if (devSet) {
      for (const targetWs of [...devSet]) {
        try {
          targetWs.close(1008, "Device revoked");
        } catch {
          // catch-ok: 已断开连接关闭时忽略异常
        }
      }
    }
    const nWs = nodeSockets.get(deviceId);
    if (nWs) {
      try {
        nWs.close(1008, "Device revoked");
      } catch {
        // catch-ok: 节点已断开时忽略异常
      }
    }
    broadcastFleet();
  };

  pairingStore = createLocalPairingStore({
    masterToken: token,
    initialDevices,
    onChanged: persist
  });

  personalSyncHub = createLocalPersonalSyncHub({
    initialState: initialPersonalSync,
    onChanged: persist,
    sendToNode: (targetNodeId, obj) => {
      const targetWs = nodeSockets.get(targetNodeId);
      if (!targetWs || targetWs.readyState !== 1) return false;
      targetWs.send(JSON.stringify(obj));
      return true;
    },
    getAuthorizedClientSockets: () =>
      [...clientSockets.values()].map((cws) => ({ ws: cws, meta: socketMeta.get(cws) || {} }))
  });

  const registerDeviceSocket = (deviceId, ws) => {
    if (!deviceId) return;
    let set = deviceSockets.get(deviceId);
    if (!set) {
      set = new Set();
      deviceSockets.set(deviceId, set);
    }
    set.add(ws);
  };

  const unregisterDeviceSocket = (deviceId, ws) => {
    if (!deviceId) return;
    const set = deviceSockets.get(deviceId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) deviceSockets.delete(deviceId);
  };

  const isDeviceOnline = (deviceId) => {
    const set = deviceSockets.get(deviceId);
    if (!set) return false;
    for (const ws of set) {
      if (ws.readyState === 1) return true;
    }
    return false;
  };

  const buildFleetPayload = () => ({
    type: "fleet_state",
    relayCapabilities: [...PA_RELAY_CAPABILITIES],
    pendingPairs: pairingStore.listPendingPairs(),
    devices: pairingStore.listDevices(isDeviceOnline),
    nodes: [...nodes.values()].map((n) => ({
      nodeId: n.nodeId,
      name: n.name,
      platform: n.platform,
      online: Boolean(n.online),
      capabilities: Array.isArray(n.capabilities) ? n.capabilities : [],
      deviceId: n.deviceId || n.nodeId,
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

  const broadcastToNodes = (obj, predicate = null) => {
    const raw = JSON.stringify(obj);
    for (const [nid, ws] of [...nodeSockets.entries()]) {
      if (ws.readyState !== 1) {
        nodeSockets.delete(nid);
        continue;
      }
      if (predicate && !predicate(socketMeta.get(ws) || {})) continue;
      ws.send(raw);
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

  const sendToDeviceWithRole = (deviceId, role, obj) => {
    const set = deviceSockets.get(deviceId);
    if (!set || set.size === 0) return false;
    const raw = JSON.stringify(obj);
    let sent = false;
    for (const ws of [...set]) {
      if (ws.readyState !== 1) {
        set.delete(ws);
        continue;
      }
      if ((socketMeta.get(ws) || {}).role !== role) continue;
      ws.send(raw);
      sent = true;
    }
    return sent;
  };

  const hasDeviceSocketWithRole = (deviceId, role) => {
    const set = deviceSockets.get(deviceId);
    if (!set) return false;
    for (const ws of set) {
      if (ws.readyState === 1 && (socketMeta.get(ws) || {}).role === role) return true;
    }
    return false;
  };

  const broadcastFleet = () => broadcastToClients(buildFleetPayload());

  const settleOfflineByAck = (nodeId, cmdId) => {
    if (!nodeId || !cmdId) return false;
    const idx = offlineQueue.findIndex((x) => x.id === cmdId && x.nodeId === nodeId);
    if (idx < 0) return false;
    offlineQueue.splice(idx, 1);
    persist();
    broadcastFleet();
    return true;
  };

  const relayRtcSignal = (senderWs, frame) => {
    const meta = socketMeta.get(senderWs) || {};
    const senderRole = meta.role === "node" ? "node" : meta.role === "client" ? "client" : "";
    const fromDeviceId = meta.deviceId || meta.nodeId || meta.clientId || "";
    const connGen = String(frame.connGen ?? "");
    const targetDeviceId = String(frame.targetDeviceId ?? "").trim();
    const targetNodeId = String(frame.targetNodeId ?? "").trim();
    const signalType = String(frame.signalType ?? "").trim();
    const expiresAt = Number(frame.expiresAt ?? 0);

    const sendErr = (reason) => {
      if (senderWs.readyState === 1) {
        senderWs.send(JSON.stringify({ type: "rtc_signal_error", connGen, reason }));
      }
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

    const revokedSet = new Set(
      pairingStore.listDevices().filter((d) => d.revokedAt).map((d) => d.deviceId)
    );
    if ((targetDeviceId && revokedSet.has(targetDeviceId)) || (targetNodeId && revokedSet.has(targetNodeId))) {
      sendErr("target_revoked");
      return;
    }

    const out = {
      type: "rtc_signal",
      connGen,
      fromDeviceId,
      targetDeviceId: targetDeviceId || targetNodeId,
      ...(targetNodeId ? { targetNodeId } : {}),
      signalType,
      payload: frame.payload ?? null,
      expiresAt
    };

    let delivered = false;
    if (senderRole === "client") {
      if (targetDeviceId) delivered = sendToDeviceWithRole(targetDeviceId, "node", out);
      if (!delivered && targetNodeId) {
        const nodeWs = nodeSockets.get(targetNodeId);
        if (nodeWs && nodeWs.readyState === 1) {
          nodeWs.send(JSON.stringify(out));
          delivered = true;
        }
      }
      if (!delivered && targetDeviceId && !targetNodeId && hasDeviceSocketWithRole(targetDeviceId, "client")) {
        sendErr("forbidden_node_role");
        return;
      }
    } else {
      if (targetDeviceId) delivered = sendToDeviceWithRole(targetDeviceId, "client", out);
      if (!delivered && targetDeviceId && hasDeviceSocketWithRole(targetDeviceId, "node")) {
        sendErr("forbidden_node_role");
        return;
      }
    }
    if (!delivered) {
      sendErr("target_unavailable");
    }
  };

  const handleControlFrame = (ws, frame) => {
    const meta = socketMeta.get(ws) || {};
    const senderDeviceId = meta.deviceId || meta.nodeId || meta.clientId || null;
    const cmdId = String(frame.cmdId ?? "");
    const replyCtl = (ok, data, error) => {
      if (!cmdId || ws.readyState !== 1) return;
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

    const canManage =
      meta.authKind === "master" || meta.authRole === "client" || meta.authRole === "desktop";
    const requireManager = () => {
      if (canManage) return true;
      replyCtl(false, undefined, "forbidden_node_role");
      return false;
    };

    if (frame.type === "pair_create") {
      if (!requireManager()) return true;
      const ticket = pairingStore.createTicket({
        ttlMs: frame.ttlMs,
        createdByDeviceId: senderDeviceId
      });
      replyCtl(true, ticket);
      return true;
    }

    if (frame.type === "pair_approve") {
      if (!requireManager()) return true;
      const res = pairingStore.approveTicket({ pairId: frame.pairId });
      if (res.ok && canActAsPaNodeRole(res.device?.role)) {
        const existing = nodes.get(res.device.deviceId);
        if (!existing) {
          nodes.set(res.device.deviceId, {
            nodeId: res.device.deviceId,
            deviceId: res.device.deviceId,
            name: res.device.name,
            platform: res.device.platform || "unknown",
            capabilities: [],
            projects: [],
            online: false,
            lastSeenAt: res.device.createdAt
          });
          persist();
        }
      }
      broadcastFleet();
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "pair_reject") {
      if (!requireManager()) return true;
      const res = pairingStore.rejectTicket({ pairId: frame.pairId });
      broadcastFleet();
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "device_revoke") {
      if (!requireManager()) return true;
      const res = pairingStore.revokeDevice({ deviceId: frame.deviceId });
      if (res.ok) {
        // 即使落盘失败也必须先立刻踢断吊销设备的活跃 WebSocket，杜绝已吊销连接继续存活
        closeRevokedDeviceSockets(res.deviceId);
        if (!persist()) {
          replyCtl(false, undefined, "persist_failed");
          return true;
        }
      }
      replyCtl(res.ok, res.ok ? res : undefined, res.error);
      return true;
    }

    if (frame.type === "list_devices") {
      if (!requireManager()) return true;
      replyCtl(true, {
        devices: pairingStore.listDevices(isDeviceOnline),
        pendingPairs: pairingStore.listPendingPairs()
      });
      return true;
    }

    if (frame.type === "rtc_signal") {
      relayRtcSignal(ws, frame);
      return true;
    }

    return false;
  };

  const handleNodeFrame = (nodeId, ws, frame) => {
    const record = nodes.get(nodeId);
    if (!record) return;
    record.lastSeenAt = new Date().toISOString();

    if (handleControlFrame(ws, frame)) return;

    // 二次防御：禁止节点通道发送任何客户端控制/审批/离线队列帧
    if (CLIENT_ONLY_FRAME_TYPES.has(String(frame.type ?? ""))) {
      if (ws.readyState === 1) {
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

    if (frame.type === "node_hello") {
      const hello = normalizeNodeHello({ ...frame, nodeId });
      record.name = hello.name;
      record.platform = hello.platform;
      record.arch = hello.arch;
      record.hostname = hello.hostname;
      record.projects = hello.projects;
      record.connectedAt = hello.connectedAt;
      if (Array.isArray(hello.capabilities)) record.capabilities = hello.capabilities;
      const meta = socketMeta.get(ws);
      if (meta?.authKind === "device" && meta.deviceId) {
        record.deviceId = meta.deviceId;
      } else if (typeof frame.deviceId === "string" && frame.deviceId.trim()) {
        record.deviceId = frame.deviceId.trim();
      }
      persist();
      broadcastFleet();
      return;
    }

    if (personalSyncHub.handleNodeFrame(nodeId, ws, frame)) {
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

    if (frame.type === "dispatch_ack" || frame.type === "turn_bound") {
      if (frame.type === "dispatch_ack" && frame.stage === "received") {
        settleOfflineByAck(nodeId, String(frame.cmdId ?? ""));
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
      if (targetClientId) sendToClient(targetClientId, out);
      else if (targetDeviceId) sendToDeviceWithRole(targetDeviceId, "client", out);
      else broadcastToClients(out);
      return;
    }

    if (frame.type === "cmd_result") {
      settleOfflineByAck(nodeId, String(frame.cmdId ?? ""));
      const out = { ...frame, nodeId };
      const targetClientId =
        typeof frame.requestClientId === "string" && frame.requestClientId.trim()
          ? frame.requestClientId.trim()
          : "";
      const targetDeviceId =
        typeof frame.requestDeviceId === "string" && frame.requestDeviceId.trim()
          ? frame.requestDeviceId.trim()
          : "";
      if (targetClientId) sendToClient(targetClientId, out);
      else if (targetDeviceId) sendToDeviceWithRole(targetDeviceId, "client", out);
      else broadcastToClients(out);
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

    if (action === "dispatch_task") {
      if (!nodes.has(nodeId)) {
        clientWs?.send(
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
      const payloadJson = JSON.stringify(payload ?? {});
      if (Buffer.byteLength(payloadJson, "utf8") > MAX_JSON_BODY_BYTES) {
        clientWs?.send(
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
      const crossNodeExisting = offlineQueue.find((x) => x.id === cmdId && x.nodeId !== nodeId);
      if (crossNodeExisting) {
        clientWs?.send(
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
      const existing = offlineQueue.find((x) => x.id === cmdId && x.nodeId === nodeId);
      if (existing) {
        if (
          computeDispatchPayloadHash(existing.action, existing.payload) !==
          computeDispatchPayloadHash(action, payload)
        ) {
          clientWs?.send(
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
      } else {
        const nodeCount = offlineQueue.filter((x) => x.nodeId === nodeId).length;
        if (
          offlineQueue.length >= MAX_OFFLINE_QUEUE_GLOBAL ||
          nodeCount >= MAX_OFFLINE_QUEUE_PER_NODE
        ) {
          clientWs?.send(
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
        offlineQueue.push({
          id: cmdId || `oq_${Date.now().toString(36)}`,
          nodeId,
          action,
          payload,
          status: "queued",
          ...(requestClientId ? { requestClientId } : {}),
          queuedAt: new Date().toISOString()
        });
        persist();
        broadcastFleet();
      }
      clientWs?.send(
        JSON.stringify({
          type: "dispatch_ack",
          cmdId,
          nodeId,
          stage: "queued",
          timestamp: new Date().toISOString()
        })
      );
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
    const meta = socketMeta.get(ws) || {};
    const requestClientId = meta.clientId ?? "";

    if (handleControlFrame(ws, frame)) return;

    const hasClientControlAuth =
      meta.authKind === "master" || meta.authRole === "client" || meta.authRole === "desktop";
    if (!hasClientControlAuth) {
      if (CLIENT_ONLY_FRAME_TYPES.has(String(frame.type ?? "")) && ws.readyState === 1) {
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

    if (personalSyncHub.handleClientFrame(ws, meta, frame)) {
      return;
    }

    if (frame.type === "client_cmd") {
      dispatchToNodeOrQueue(
        {
          nodeId: String(frame.nodeId ?? "").trim(),
          cmdId: normalizePaCmdId(frame.cmdId, {
            prefix: "c",
            randomSuffix: crypto.randomBytes(4).toString("hex")
          }),
          action: String(frame.action ?? ""),
          payload:
            frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
              ? frame.payload
              : {},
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
      const nodeRecord = nodes.get(nodeId);
      const signingSecret = pairingStore.getNodeApprovalSecret(nodeRecord?.deviceId || nodeId);
      const sig = signApprovalAction(signingSecret, {
        nodeId,
        sessionId,
        approvalId,
        decision,
        exp,
        responseValue
      });
      const cmdId = normalizePaCmdId(frame.cmdId, {
        prefix: "app",
        randomSuffix: crypto.randomBytes(4).toString("hex")
      });
      dispatchToNodeOrQueue(
        {
          nodeId,
          cmdId,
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
      const targetNodeId = typeof frame.nodeId === "string" ? frame.nodeId.trim() : "";
      const idx = offlineQueue.findIndex(
        (x) => x.id === id && (!targetNodeId || x.nodeId === targetNodeId)
      );
      if (idx < 0) return;
      const item = offlineQueue[idx];
      const nodeWs = nodeSockets.get(item.nodeId);
      if (!nodeWs || nodeWs.readyState !== 1) return;
      const nodeRec = nodes.get(item.nodeId);
      const supportsAckDelete =
        Array.isArray(nodeRec?.capabilities) && nodeRec.capabilities.includes("dispatch_ack_v1");

      if (supportsAckDelete) {
        item.status = "delivering";
        persist();
        broadcastFleet();
      } else {
        offlineQueue.splice(idx, 1);
        persist();
        broadcastFleet();
      }

      nodeWs.send(
        JSON.stringify({
          type: "cmd_dispatch",
          cmdId: item.id,
          action: item.action,
          payload: item.payload,
          ...(requestClientId ? { requestClientId } : item.requestClientId ? { requestClientId: item.requestClientId } : {})
        })
      );
      return;
    }

    if (frame.type === "drop_offline_item") {
      const id = String(frame.id ?? "");
      const targetNodeId = typeof frame.nodeId === "string" ? frame.nodeId.trim() : "";
      const idx = offlineQueue.findIndex(
        (x) => x.id === id && (!targetNodeId || x.nodeId === targetNodeId)
      );
      if (idx >= 0) {
        offlineQueue.splice(idx, 1);
        persist();
        broadcastFleet();
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (parsedUrl.pathname === "/healthz") {
      // 未鉴权健康探针严禁暴露在线节点数、离线队列数等内部舰队拓扑
      sendJson(res, 200, {
        ok: true,
        service: "equaxis-pa-relay",
        relayCapabilities: [...PA_RELAY_CAPABILITIES]
      });
      return;
    }
    if (parsedUrl.pathname === "/manifest.webmanifest") {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", ...SECURITY_HEADERS });
      res.end(buildPaManifestJson());
      return;
    }
    if (parsedUrl.pathname === "/sw.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        ...SECURITY_HEADERS
      });
      res.end(buildPaServiceWorkerJs());
      return;
    }
    if (parsedUrl.pathname === "/app.css") {
      const immutable = parsedUrl.searchParams.get("v") === PA_PWA_ASSET_VERSION;
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
        ...SECURITY_HEADERS
      });
      res.end(buildPaPwaCss());
      return;
    }
    if (parsedUrl.pathname === "/app.js") {
      const immutable = parsedUrl.searchParams.get("v") === PA_PWA_ASSET_VERSION;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
        ...SECURITY_HEADERS
      });
      res.end(buildPaPwaJs({ defaultRelayUrl: publicRelayUrl }));
      return;
    }
    if (parsedUrl.pathname === "/" || parsedUrl.pathname === "/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Equaxis-Pwa": "legacy-deprecated",
        "Content-Security-Policy": PA_PWA_CSP,
        ...SECURITY_HEADERS
      });
      res.end(buildPaPwaHtml({ defaultRelayUrl: publicRelayUrl }));
      return;
    }

    if (parsedUrl.pathname === "/api/pair/claim" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const clientIp = req.socket?.remoteAddress || "";
        const claimed = pairingStore.claimTicket(body, { clientIp });
        if (!claimed.ok) {
          sendJson(res, claimed.statusCode || 400, { ok: false, error: claimed.error });
          return;
        }
        broadcastFleet();
        const notice = { type: "pair_pending", request: claimed.request };
        broadcastToClients(notice);
        broadcastToNodes(notice, (m) => m.authKind === "master" || m.authRole === "desktop");
        sendJson(res, 200, {
          ok: true,
          pairId: claimed.pairId,
          status: claimed.status,
          verifyCode: claimed.verifyCode,
          claimSecret: claimed.claimSecret,
          expiresAt: claimed.expiresAt
        });
      } catch (err) {
        sendJsonError(res, err);
      }
      return;
    }

    if (parsedUrl.pathname === "/api/pair/status" && req.method === "GET") {
      const pairId = parsedUrl.searchParams.get("pairId") ?? "";
      const deviceId = parsedUrl.searchParams.get("deviceId") ?? "";
      const claimSecret = String(
        req.headers["x-equaxis-claim-secret"] ??
          parsedUrl.searchParams.get("claimSecret") ??
          ""
      );
      const st = pairingStore.readStatusAndConsumeToken({ pairId, deviceId, claimSecret });
      sendJson(res, st.ok ? 200 : st.statusCode || 400, {
        ...st,
        ...(st.status === "approved" ? { relayCapabilities: [...PA_RELAY_CAPABILITIES] } : {})
      });
      return;
    }

    if (
      parsedUrl.pathname.startsWith("/api/pair/") ||
      parsedUrl.pathname.startsWith("/api/devices") ||
      parsedUrl.pathname.startsWith("/api/personal/")
    ) {
      const cred = extractCredential(parsedUrl, req.headers);
      const auth = pairingStore.authorizeToken(cred);
      if (!auth.ok) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      if (parsedUrl.pathname === "/api/pair/create" && req.method === "POST") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const ticket = pairingStore.createTicket({
            ttlMs: body.ttlMs,
            createdByDeviceId: auth.deviceId ?? body.createdByDeviceId ?? null
          });
          sendJson(res, 200, { ok: true, ...ticket });
        } catch (err) {
          sendJsonError(res, err);
        }
        return;
      }

      if (parsedUrl.pathname === "/api/pair/approve" && req.method === "POST") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const approved = pairingStore.approveTicket({ pairId: body.pairId });
          if (!approved.ok) {
            sendJson(res, approved.statusCode || 400, { ok: false, error: approved.error });
            return;
          }
          if (canActAsPaNodeRole(approved.device?.role) && !nodes.has(approved.device.deviceId)) {
            nodes.set(approved.device.deviceId, {
              nodeId: approved.device.deviceId,
              deviceId: approved.device.deviceId,
              name: approved.device.name,
              platform: approved.device.platform || "unknown",
              capabilities: [],
              projects: [],
              online: false,
              lastSeenAt: approved.device.createdAt
            });
            persist();
          }
          broadcastFleet();
          sendJson(res, 200, approved);
        } catch (err) {
          sendJsonError(res, err);
        }
        return;
      }

      if (parsedUrl.pathname === "/api/pair/reject" && req.method === "POST") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const rejected = pairingStore.rejectTicket({ pairId: body.pairId });
          broadcastFleet();
          sendJson(res, rejected.ok ? 200 : rejected.statusCode || 400, rejected);
        } catch (err) {
          sendJsonError(res, err);
        }
        return;
      }

      if (parsedUrl.pathname === "/api/devices" && req.method === "GET") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          devices: pairingStore.listDevices(isDeviceOnline),
          pendingPairs: pairingStore.listPendingPairs()
        });
        return;
      }

      if (parsedUrl.pathname === "/api/devices/revoke" && req.method === "POST") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const revoked = pairingStore.revokeDevice({ deviceId: body.deviceId });
          if (!revoked.ok) {
            sendJson(res, revoked.statusCode || 404, revoked);
            return;
          }
          // 无论落盘成功与否，优先踢断已吊销设备的全部活跃连接并回收个人同步权限
          personalSyncHub.revokeDeviceAccess(revoked.deviceId);
          closeRevokedDeviceSockets(revoked.deviceId);
          if (!persist()) {
            sendJson(res, 500, { ok: false, error: "persist_failed" });
            return;
          }
          sendJson(res, 200, revoked);
        } catch (err) {
          sendJsonError(res, err);
        }
        return;
      }

      if (parsedUrl.pathname === "/api/personal/access" && req.method === "GET") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        sendJson(res, 200, { ok: true, ...personalSyncHub.listAccessState() });
        return;
      }

      if (parsedUrl.pathname === "/api/personal/access" && req.method === "POST") {
        if (!canManageFleetDevices(auth)) {
          sendJson(res, 403, { ok: false, error: "forbidden_node_role" });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const result = personalSyncHub.setAccess({
            deviceId: body.deviceId,
            level: body.level,
            primaryNodeId: body.primaryNodeId
          });
          sendJson(res, result.ok ? 200 : result.statusCode || 400, result);
        } catch (err) {
          sendJsonError(res, err);
        }
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: "Not Found" });
  });

  server.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const candidateToken = extractCredential(parsedUrl, req.headers);
    const auth = pairingStore.authorizeToken(candidateToken);
    if (!auth.ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const authKind = auth.kind;
    const authRole = auth.kind === "master" ? "master" : auth.device?.role || "unknown";

    if (parsedUrl.pathname === "/ws/node") {
      const nodeCheck = validateNodeWsAuthorization(auth, parsedUrl.searchParams.get("nodeId"));
      if (!nodeCheck.ok) {
        const statusText = nodeCheck.statusCode === 400 ? "Bad Request" : "Forbidden";
        socket.write(`HTTP/1.1 ${nodeCheck.statusCode} ${statusText}\r\n\r\n`);
        socket.destroy();
        return;
      }
      const nodeId = nodeCheck.nodeId;
      const ws = upgradeToWebSocket(req, socket, head);
      if (!ws) return;

      const deviceId =
        auth.deviceId ||
        String(parsedUrl.searchParams.get("deviceId") ?? "").trim() ||
        nodeId;
      socketMeta.set(ws, { role: "node", nodeId, deviceId, authKind, authRole });
      registerDeviceSocket(deviceId, ws);

      const prev = nodeSockets.get(nodeId);
      nodeSockets.set(nodeId, ws);
      if (prev && prev !== ws) prev.close(1000, "Replaced by new connection");

      const existing = nodes.get(nodeId);
      nodes.set(nodeId, {
        nodeId,
        deviceId,
        name: existing?.name || nodeId,
        platform: existing?.platform || "unknown",
        arch: existing?.arch || "",
        hostname: existing?.hostname || "",
        capabilities: existing?.capabilities ?? [],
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
        handleNodeFrame(nodeId, ws, frame);
      });

      ws.on("close", () => {
        unregisterDeviceSocket(deviceId, ws);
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
      const clientCheck = validateClientWsAuthorization(auth);
      if (!clientCheck.ok) {
        const body = JSON.stringify({ ok: false, error: clientCheck.error });
        const statusText = clientCheck.statusCode === 401 ? "Unauthorized" : "Forbidden";
        socket.write(
          `HTTP/1.1 ${clientCheck.statusCode} ${statusText}\r\n` +
            `Content-Type: application/json; charset=utf-8\r\n` +
            `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
            `Cache-Control: no-store\r\n` +
            `X-Content-Type-Options: nosniff\r\n` +
            `X-Frame-Options: DENY\r\n` +
            `Referrer-Policy: no-referrer\r\n` +
            `Connection: close\r\n\r\n` +
            body
        );
        socket.destroy();
        return;
      }
      const ws = upgradeToWebSocket(req, socket, head);
      if (!ws) return;
      const clientId = `c_${crypto.randomUUID()}`;
      const deviceId =
        auth.deviceId ||
        String(parsedUrl.searchParams.get("deviceId") ?? "").trim() ||
        clientId;
      socketMeta.set(ws, { role: "client", clientId, deviceId, authKind, authRole });
      clientSockets.set(clientId, ws);
      registerDeviceSocket(deviceId, ws);

      ws.send(JSON.stringify(buildFleetPayload()));
      ws.on("message", (raw) => {
        const frame = safeParseJsonFrame(raw);
        if (frame) {
          if (frame.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: frame.ts ?? Date.now() }));
            return;
          }
          handleClientFrame(ws, frame);
        }
      });
      ws.on("close", () => {
        unregisterDeviceSocket(deviceId, ws);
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
    deviceSockets.clear();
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
