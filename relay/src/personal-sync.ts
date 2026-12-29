import {
  PA_MAX_PERSONAL_OUTBOX_OPS,
  canReadPersonalSync,
  canWritePersonalOffline,
  normalizePersonalAccessLevel,
  validateEncryptedPersonalEnvelope,
  validatePersonalOfflineOp
} from "../../packages/protocol/pa-personal-sync.mjs";
import { PA_SAFE_NODE_ID_RE } from "../../packages/protocol/pa-relay-security.mjs";

type PersonalAccessLevel = "none" | "read_only" | "full";

type StoredPersonalSnapshotRow = {
  primary_node_id: string;
  envelope_json: string;
  stored_at: string;
};

type StoredPersonalOutboxRow = {
  op_id: string;
  device_id: string;
  op_type: string;
  envelope_json: string;
  created_at: string;
  queued_at: string;
};

/** 初始化 Cloudflare Worker DO 的个人加密同步 SQLite 表（与 fleet_state 物理隔离）。 */
export function initCloudPersonalSyncTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS personal_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS personal_access (
      device_id TEXT PRIMARY KEY,
      access_level TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS personal_snapshots (
      slot TEXT PRIMARY KEY,
      primary_node_id TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      stored_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS personal_outbox (
      op_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      op_type TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      queued_at TEXT NOT NULL
    );
  `);
}

export function getCloudPrimaryNodeId(sql: SqlStorage): string | null {
  const row = sql
    .exec<{ value: string }>("SELECT value FROM personal_meta WHERE key = 'primary_node_id'")
    .toArray()[0];
  return row?.value || null;
}

export function getCloudDevicePersonalAccess(sql: SqlStorage, deviceId: string | null): PersonalAccessLevel {
  if (!deviceId) return "none";
  const row = sql
    .exec<{ access_level: string }>(
      "SELECT access_level FROM personal_access WHERE device_id = ?",
      deviceId
    )
    .toArray()[0];
  return normalizePersonalAccessLevel(row?.access_level, "none") as PersonalAccessLevel;
}

export function setCloudPersonalAccess(
  sql: SqlStorage,
  input: { deviceId?: unknown; level?: unknown; primaryNodeId?: unknown }
): { ok: true; primaryNodeId: string | null; deviceAccess: Record<string, string> } | { ok: false; statusCode: number; error: string } {
  const now = new Date().toISOString();
  if (input.primaryNodeId !== undefined && input.primaryNodeId !== null && input.primaryNodeId !== "") {
    const cleanPrimary = String(input.primaryNodeId).trim();
    if (!PA_SAFE_NODE_ID_RE.test(cleanPrimary)) {
      return { ok: false, statusCode: 400, error: "Invalid primaryNodeId" };
    }
    sql.exec(
      `INSERT INTO personal_meta (key, value) VALUES ('primary_node_id', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      cleanPrimary
    );
  }
  if (input.deviceId !== undefined && input.deviceId !== null && input.deviceId !== "") {
    const cleanDev = String(input.deviceId).trim();
    if (!PA_SAFE_NODE_ID_RE.test(cleanDev)) {
      return { ok: false, statusCode: 400, error: "Invalid deviceId" };
    }
    const level = normalizePersonalAccessLevel(input.level, "none");
    if (level === "none") {
      sql.exec("DELETE FROM personal_access WHERE device_id = ?", cleanDev);
    } else {
      sql.exec(
        `INSERT INTO personal_access (device_id, access_level, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET access_level = excluded.access_level, updated_at = excluded.updated_at`,
        cleanDev,
        level,
        now
      );
    }
  }
  return { ok: true, ...listCloudPersonalAccessState(sql) };
}

export function revokeCloudPersonalAccess(sql: SqlStorage, deviceId: string): void {
  sql.exec("DELETE FROM personal_access WHERE device_id = ?", deviceId);
}

export function listCloudPersonalAccessState(sql: SqlStorage): {
  primaryNodeId: string | null;
  deviceAccess: Record<string, string>;
  hasSnapshot: boolean;
  pendingOfflineOpsCount: number;
} {
  const accessRows = sql
    .exec<{ device_id: string; access_level: string }>(
      "SELECT device_id, access_level FROM personal_access"
    )
    .toArray();
  const deviceAccess: Record<string, string> = {};
  for (const row of accessRows) {
    deviceAccess[row.device_id] = row.access_level;
  }
  const hasSnapshot =
    sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM personal_snapshots").toArray()[0]?.cnt > 0;
  const pendingOfflineOpsCount =
    sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM personal_outbox").toArray()[0]?.cnt ?? 0;
  return {
    primaryNodeId: getCloudPrimaryNodeId(sql),
    deviceAccess,
    hasSnapshot,
    pendingOfflineOpsCount
  };
}

export function resolveCloudClientPersonalAccess(sql: SqlStorage, tags: string[]): PersonalAccessLevel {
  if (tags.includes("auth:master")) return "full";
  const devTag = tags.find((t) => t.startsWith("device:"));
  const deviceId = devTag ? devTag.slice("device:".length) : null;
  return getCloudDevicePersonalAccess(sql, deviceId);
}

export interface CloudPersonalSyncCallbacks {
  sendToNode: (nodeId: string, frame: unknown) => boolean;
  getClientSockets: () => Array<{ ws: WebSocket; tags: string[] }>;
}

function pushCloudToAuthorizedClients(
  sql: SqlStorage,
  callbacks: CloudPersonalSyncCallbacks,
  frame: unknown
): void {
  const raw = JSON.stringify(frame);
  for (const { ws, tags } of callbacks.getClientSockets()) {
    const level = resolveCloudClientPersonalAccess(sql, tags);
    if (!canReadPersonalSync(level)) continue;
    try {
      ws.send(raw);
    } catch {
      // catch-ok: 客户端已休眠断线时交由 webSocketClose 回收
    }
  }
}

export function handleCloudPersonalNodeFrame(
  sql: SqlStorage,
  nodeId: string,
  ws: WebSocket,
  frame: Record<string, unknown>,
  callbacks: CloudPersonalSyncCallbacks
): boolean {
  const type = String(frame.type ?? "");
  const primaryNodeId = getCloudPrimaryNodeId(sql);

  if (type === "personal_snapshot_push") {
    if (primaryNodeId && primaryNodeId !== nodeId) {
      ws.send(JSON.stringify({ type: "personal_sync_ack", action: "snapshot_push", ok: false, error: "not_primary_personal_node" }));
      return true;
    }
    const envCheck = validateEncryptedPersonalEnvelope(frame.envelope);
    if (!envCheck.ok) {
      ws.send(JSON.stringify({ type: "personal_sync_ack", action: "snapshot_push", ok: false, error: envCheck.error }));
      return true;
    }
    const effectivePrimary = primaryNodeId ?? nodeId;
    if (!primaryNodeId) {
      sql.exec(
        `INSERT INTO personal_meta (key, value) VALUES ('primary_node_id', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        effectivePrimary
      );
    }
    const storedAt = new Date().toISOString();
    sql.exec(
      `INSERT INTO personal_snapshots (slot, primary_node_id, envelope_json, stored_at)
       VALUES ('latest', ?, ?, ?)
       ON CONFLICT(slot) DO UPDATE SET
         primary_node_id = excluded.primary_node_id,
         envelope_json = excluded.envelope_json,
         stored_at = excluded.stored_at`,
      effectivePrimary,
      JSON.stringify(envCheck.value),
      storedAt
    );
    ws.send(JSON.stringify({ type: "personal_sync_ack", action: "snapshot_push", ok: true, rev: envCheck.value.rev }));
    pushCloudToAuthorizedClients(sql, callbacks, {
      type: "personal_snapshot_update",
      primaryNodeId: effectivePrimary,
      envelope: envCheck.value,
      storedAt
    });
    return true;
  }

  if (type === "personal_offline_drain") {
    if (primaryNodeId && primaryNodeId !== nodeId) {
      ws.send(JSON.stringify({ type: "personal_offline_batch", ok: false, error: "not_primary_personal_node", ops: [] }));
      return true;
    }
    const rows = sql
      .exec<StoredPersonalOutboxRow>("SELECT * FROM personal_outbox ORDER BY queued_at ASC LIMIT ?", PA_MAX_PERSONAL_OUTBOX_OPS)
      .toArray();
    const ops = rows.map((r) => ({
      opId: r.op_id,
      deviceId: r.device_id,
      opType: r.op_type,
      envelope: JSON.parse(r.envelope_json),
      createdAt: r.created_at,
      queuedAt: r.queued_at
    }));
    ws.send(JSON.stringify({ type: "personal_offline_batch", ok: true, primaryNodeId: primaryNodeId ?? nodeId, ops }));
    return true;
  }

  if (type === "personal_offline_ack") {
    if (primaryNodeId && primaryNodeId !== nodeId) {
      ws.send(JSON.stringify({ type: "personal_sync_ack", action: "offline_ack", ok: false, error: "not_primary_personal_node" }));
      return true;
    }
    const opIds = (Array.isArray(frame.opIds) ? frame.opIds : [])
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);
    let removed = 0;
    for (const opId of opIds) {
      const exists = sql.exec<{ op_id: string }>("SELECT op_id FROM personal_outbox WHERE op_id = ?", opId).toArray()[0];
      if (exists) {
        sql.exec("DELETE FROM personal_outbox WHERE op_id = ?", opId);
        removed += 1;
      }
    }
    const remaining = sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM personal_outbox").toArray()[0]?.cnt ?? 0;
    ws.send(JSON.stringify({ type: "personal_sync_ack", action: "offline_ack", ok: true, removed, remaining }));
    if (removed > 0) {
      pushCloudToAuthorizedClients(sql, callbacks, { type: "personal_offline_settled", opIds, remaining });
    }
    return true;
  }

  return false;
}

export function handleCloudPersonalClientFrame(
  sql: SqlStorage,
  ws: WebSocket,
  tags: string[],
  frame: Record<string, unknown>,
  callbacks: CloudPersonalSyncCallbacks
): boolean {
  const type = String(frame.type ?? "");
  const level = resolveCloudClientPersonalAccess(sql, tags);

  if (type === "personal_snapshot_fetch") {
    if (!canReadPersonalSync(level)) {
      ws.send(JSON.stringify({ type: "personal_sync_error", action: "snapshot_fetch", code: "personal_access_denied", error: "Device is not authorized for personal_sync" }));
      return true;
    }
    const row = sql
      .exec<StoredPersonalSnapshotRow>("SELECT primary_node_id, envelope_json, stored_at FROM personal_snapshots WHERE slot = 'latest'")
      .toArray()[0];
    const pendingOfflineCount =
      sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM personal_outbox").toArray()[0]?.cnt ?? 0;
    ws.send(
      JSON.stringify({
        type: "personal_snapshot_data",
        ok: true,
        accessLevel: level,
        primaryNodeId: row?.primary_node_id ?? getCloudPrimaryNodeId(sql),
        envelope: row ? JSON.parse(row.envelope_json) : null,
        storedAt: row?.stored_at ?? null,
        pendingOfflineCount
      })
    );
    return true;
  }

  if (type === "personal_offline_enqueue") {
    const rawOp = frame.op && typeof frame.op === "object" ? (frame.op as Record<string, unknown>) : {};
    const reqOpId = typeof rawOp.opId === "string" ? rawOp.opId.trim() : "";
    if (!canWritePersonalOffline(level)) {
      ws.send(JSON.stringify({ type: "personal_offline_ack_client", opId: reqOpId, ok: false, error: "personal_access_denied" }));
      return true;
    }
    const opCheck = validatePersonalOfflineOp(frame.op);
    if (!opCheck.ok) {
      ws.send(JSON.stringify({ type: "personal_offline_ack_client", opId: reqOpId, ok: false, error: opCheck.error }));
      return true;
    }
    const existing = sql
      .exec<StoredPersonalOutboxRow>("SELECT * FROM personal_outbox WHERE op_id = ?", opCheck.value.opId)
      .toArray()[0];
    if (existing) {
      const prevEnv = JSON.parse(existing.envelope_json);
      const same =
        existing.op_type === opCheck.value.opType &&
        prevEnv?.ciphertextB64 === opCheck.value.envelope.ciphertextB64 &&
        prevEnv?.ivB64 === opCheck.value.envelope.ivB64;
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
    const count = sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM personal_outbox").toArray()[0]?.cnt ?? 0;
    if (count >= PA_MAX_PERSONAL_OUTBOX_OPS) {
      ws.send(JSON.stringify({ type: "personal_offline_ack_client", opId: opCheck.value.opId, ok: false, error: "personal_outbox_full" }));
      return true;
    }
    const devTag = tags.find((t) => t.startsWith("device:"));
    const deviceId = devTag ? devTag.slice("device:".length) : "master";
    const queuedAt = new Date().toISOString();
    sql.exec(
      `INSERT INTO personal_outbox (op_id, device_id, op_type, envelope_json, created_at, queued_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      opCheck.value.opId,
      deviceId,
      opCheck.value.opType,
      JSON.stringify(opCheck.value.envelope),
      opCheck.value.createdAt,
      queuedAt
    );
    ws.send(JSON.stringify({ type: "personal_offline_ack_client", opId: opCheck.value.opId, ok: true, deduplicated: false, queued: true }));
    const primaryNodeId = getCloudPrimaryNodeId(sql);
    if (primaryNodeId) {
      callbacks.sendToNode(primaryNodeId, {
        type: "personal_offline_available",
        pendingCount: count + 1,
        latestOpId: opCheck.value.opId
      });
    }
    return true;
  }

  return false;
}
