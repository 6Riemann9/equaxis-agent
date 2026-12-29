import {
  PA_MAX_PERSONAL_OUTBOX_OPS,
  canReadPersonalSync,
  canWritePersonalOffline,
  normalizePersonalAccessLevel,
  validateEncryptedPersonalEnvelope,
  validatePersonalOfflineOp
} from "#protocol/pa-personal-sync";
import { PA_SAFE_NODE_ID_RE } from "#protocol/pa-relay-security";

/**
 * Local Relay 独立个人同步中枢（绝不混入 `fleet_state` 全局广播）。
 * - 仅接受 Primary Node 上传的 AES-256-GCM 加密快照；
 * - 仅定向下发给显式授予 `read_only` / `full` 个人访问权限的设备；
 * - 离线 Outbox 仅放行低风险白名单操作并按 `opId` 幂等防重，硬拒高危审批。
 */
export function createLocalPersonalSyncHub({
  initialState = null,
  onChanged = () => {},
  sendToNode = () => false,
  getAuthorizedClientSockets = () => []
} = {}) {
  /** @type {Map<string, "none" | "read_only" | "full">} */
  const deviceAccess = new Map();
  let primaryNodeId =
    typeof initialState?.primaryNodeId === "string" && PA_SAFE_NODE_ID_RE.test(initialState.primaryNodeId)
      ? initialState.primaryNodeId
      : null;
  let latestSnapshot = initialState?.latestSnapshot ?? null;
  /** @type {Array<{ opId: string; deviceId: string; opType: string; envelope: any; createdAt: string; queuedAt: string }>} */
  const offlineOps = Array.isArray(initialState?.offlineOps) ? [...initialState.offlineOps] : [];

  if (initialState?.deviceAccess && typeof initialState.deviceAccess === "object") {
    for (const [devId, level] of Object.entries(initialState.deviceAccess)) {
      if (PA_SAFE_NODE_ID_RE.test(devId)) {
        deviceAccess.set(devId, normalizePersonalAccessLevel(level, "none"));
      }
    }
  }

  const getDeviceAccess = (deviceId) => {
    if (!deviceId) return "none";
    return deviceAccess.get(String(deviceId)) ?? "none";
  };

  const resolveClientAccess = (meta) => {
    if (!meta || typeof meta !== "object") return "none";
    if (meta.authKind === "master") return "full";
    if (meta.authKind === "device" && meta.deviceId) {
      return getDeviceAccess(meta.deviceId);
    }
    return "none";
  };

  const setAccess = ({ deviceId, level, primaryNodeId: nextPrimary }) => {
    if (nextPrimary !== undefined && nextPrimary !== null && nextPrimary !== "") {
      const cleanPrimary = String(nextPrimary).trim();
      if (!PA_SAFE_NODE_ID_RE.test(cleanPrimary)) {
        return { ok: false, statusCode: 400, error: "Invalid primaryNodeId" };
      }
      primaryNodeId = cleanPrimary;
    }
    if (deviceId !== undefined && deviceId !== null && deviceId !== "") {
      const cleanDev = String(deviceId).trim();
      if (!PA_SAFE_NODE_ID_RE.test(cleanDev)) {
        return { ok: false, statusCode: 400, error: "Invalid deviceId" };
      }
      const normLevel = normalizePersonalAccessLevel(level, "none");
      if (normLevel === "none") deviceAccess.delete(cleanDev);
      else deviceAccess.set(cleanDev, normLevel);
    }
    onChanged();
    return { ok: true, primaryNodeId, deviceAccess: Object.fromEntries(deviceAccess.entries()) };
  };

  const revokeDeviceAccess = (deviceId) => {
    if (deviceAccess.delete(String(deviceId ?? ""))) {
      onChanged();
    }
  };

  const listAccessState = () => ({
    primaryNodeId,
    deviceAccess: Object.fromEntries(deviceAccess.entries()),
    hasSnapshot: Boolean(latestSnapshot),
    pendingOfflineOpsCount: offlineOps.length
  });

  const exportPersistedState = () => ({
    primaryNodeId,
    deviceAccess: Object.fromEntries(deviceAccess.entries()),
    latestSnapshot,
    offlineOps: [...offlineOps]
  });

  const pushToAuthorizedClients = (frame) => {
    const raw = JSON.stringify(frame);
    for (const { ws, meta } of getAuthorizedClientSockets()) {
      if (!ws || ws.readyState !== 1) continue;
      if (!canReadPersonalSync(resolveClientAccess(meta))) continue;
      ws.send(raw);
    }
  };

  const handleNodeFrame = (nodeId, ws, frame) => {
    const type = String(frame?.type ?? "");
    if (type === "personal_snapshot_push") {
      if (primaryNodeId && primaryNodeId !== nodeId) {
        ws.send(
          JSON.stringify({
            type: "personal_sync_ack",
            action: "snapshot_push",
            ok: false,
            error: "not_primary_personal_node"
          })
        );
        return true;
      }
      const envCheck = validateEncryptedPersonalEnvelope(frame.envelope);
      if (!envCheck.ok) {
        ws.send(
          JSON.stringify({
            type: "personal_sync_ack",
            action: "snapshot_push",
            ok: false,
            error: envCheck.error
          })
        );
        return true;
      }
      if (!primaryNodeId) primaryNodeId = nodeId;
      latestSnapshot = {
        primaryNodeId,
        envelope: envCheck.value,
        storedAt: new Date().toISOString()
      };
      onChanged();
      ws.send(
        JSON.stringify({
          type: "personal_sync_ack",
          action: "snapshot_push",
          ok: true,
          rev: envCheck.value.rev
        })
      );
      // 关键隐私红线：仅向已授权个人同步的客户端定向发送，绝不进入 fleet_state 广播！
      pushToAuthorizedClients({
        type: "personal_snapshot_update",
        primaryNodeId,
        envelope: envCheck.value,
        storedAt: latestSnapshot.storedAt
      });
      return true;
    }

    if (type === "personal_offline_drain") {
      if (primaryNodeId && primaryNodeId !== nodeId) {
        ws.send(
          JSON.stringify({
            type: "personal_offline_batch",
            ok: false,
            error: "not_primary_personal_node",
            ops: []
          })
        );
        return true;
      }
      ws.send(
        JSON.stringify({
          type: "personal_offline_batch",
          ok: true,
          primaryNodeId: primaryNodeId ?? nodeId,
          ops: [...offlineOps]
        })
      );
      return true;
    }

    if (type === "personal_offline_ack") {
      if (primaryNodeId && primaryNodeId !== nodeId) {
        ws.send(
          JSON.stringify({
            type: "personal_sync_ack",
            action: "offline_ack",
            ok: false,
            error: "not_primary_personal_node"
          })
        );
        return true;
      }
      const ackIds = new Set(
        (Array.isArray(frame.opIds) ? frame.opIds : [])
          .map((item) => String(item ?? "").trim())
          .filter(Boolean)
      );
      let removed = 0;
      for (let i = offlineOps.length - 1; i >= 0; i -= 1) {
        if (ackIds.has(offlineOps[i].opId)) {
          offlineOps.splice(i, 1);
          removed += 1;
        }
      }
      if (removed > 0) onChanged();
      ws.send(
        JSON.stringify({
          type: "personal_sync_ack",
          action: "offline_ack",
          ok: true,
          removed,
          remaining: offlineOps.length
        })
      );
      if (removed > 0) {
        pushToAuthorizedClients({
          type: "personal_offline_settled",
          opIds: [...ackIds],
          remaining: offlineOps.length
        });
      }
      return true;
    }

    return false;
  };

  const handleClientFrame = (ws, meta, frame) => {
    const type = String(frame?.type ?? "");
    if (type === "personal_snapshot_fetch") {
      const level = resolveClientAccess(meta);
      if (!canReadPersonalSync(level)) {
        ws.send(
          JSON.stringify({
            type: "personal_sync_error",
            action: "snapshot_fetch",
            code: "personal_access_denied",
            error: "Device is not authorized for personal_sync"
          })
        );
        return true;
      }
      ws.send(
        JSON.stringify({
          type: "personal_snapshot_data",
          ok: true,
          accessLevel: level,
          primaryNodeId,
          envelope: latestSnapshot?.envelope ?? null,
          storedAt: latestSnapshot?.storedAt ?? null,
          pendingOfflineCount: offlineOps.length
        })
      );
      return true;
    }

    if (type === "personal_offline_enqueue") {
      const level = resolveClientAccess(meta);
      const reqOpId = typeof frame?.op?.opId === "string" ? frame.op.opId.trim() : "";
      if (!canWritePersonalOffline(level)) {
        ws.send(
          JSON.stringify({
            type: "personal_offline_ack_client",
            opId: reqOpId,
            ok: false,
            error: "personal_access_denied"
          })
        );
        return true;
      }
      const opCheck = validatePersonalOfflineOp(frame.op);
      if (!opCheck.ok) {
        ws.send(
          JSON.stringify({
            type: "personal_offline_ack_client",
            opId: reqOpId,
            ok: false,
            error: opCheck.error
          })
        );
        return true;
      }
      const existing = offlineOps.find((item) => item.opId === opCheck.value.opId);
      if (existing) {
        const same =
          existing.opType === opCheck.value.opType &&
          existing.envelope?.ciphertextB64 === opCheck.value.envelope.ciphertextB64 &&
          existing.envelope?.ivB64 === opCheck.value.envelope.ivB64;
        ws.send(
          JSON.stringify({
            type: "personal_offline_ack_client",
            opId: opCheck.value.opId,
            ok: same,
            deduplicated: same,
            ...(same ? {} : { error: "op_id_conflict" })
          })
        );
        return true;
      }
      if (offlineOps.length >= PA_MAX_PERSONAL_OUTBOX_OPS) {
        ws.send(
          JSON.stringify({
            type: "personal_offline_ack_client",
            opId: opCheck.value.opId,
            ok: false,
            error: "personal_outbox_full"
          })
        );
        return true;
      }
      const entry = {
        ...opCheck.value,
        deviceId: String(meta?.deviceId ?? meta?.clientId ?? "master"),
        queuedAt: new Date().toISOString()
      };
      offlineOps.push(entry);
      onChanged();
      ws.send(
        JSON.stringify({
          type: "personal_offline_ack_client",
          opId: entry.opId,
          ok: true,
          deduplicated: false,
          queued: true
        })
      );
      if (primaryNodeId) {
        sendToNode(primaryNodeId, {
          type: "personal_offline_available",
          pendingCount: offlineOps.length,
          latestOpId: entry.opId
        });
      }
      return true;
    }

    return false;
  };

  return {
    setAccess,
    revokeDeviceAccess,
    listAccessState,
    exportPersistedState,
    resolveClientAccess,
    handleNodeFrame,
    handleClientFrame
  };
}
