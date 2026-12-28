import {
  PA_MAX_PAIR_ATTEMPTS as MAX_PAIR_ATTEMPTS,
  PA_PAIR_TTL_MS as PAIR_TTL_MS,
  PA_RELAY_CAPABILITIES,
  canActAsPaNodeRole,
  normalizePairClaimInput
} from "../../packages/protocol/pa-relay-security.mjs";

export { PA_RELAY_CAPABILITIES, PAIR_TTL_MS, MAX_PAIR_ATTEMPTS };

export type StoredDeviceRow = {
  device_id: string;
  name: string;
  role: string;
  platform: string;
  token_hash: string;
  approval_secret?: string | null;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

export type StoredPairingRow = {
  pair_id: string;
  pair_code: string;
  status: string;
  attempts: number;
  max_attempts: number;
  created_by_device_id: string | null;
  created_at: string;
  expires_at: string;
  claimed_device_id: string | null;
  claimed_name: string | null;
  claimed_role: string | null;
  claimed_platform: string | null;
  claimed_public_key: string | null;
  verify_code: string | null;
  claimed_at: string | null;
  pending_device_token: string | null;
  pending_approval_secret?: string | null;
  claim_secret_hash?: string | null;
};

export async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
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

function randomBase64Url(byteLen: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(byteLen));
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomPairCode(): string {
  // 拒绝采样避免 2^32 % 1_000_000 产生的模偏差（消除 CodeQL biased-cryptographic-random）
  const range = 1_000_000;
  const limit = Math.floor(0x1_0000_0000 / range) * range;
  const arr = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(arr);
    if (arr[0] < limit) {
      return String(arr[0] % range).padStart(6, "0");
    }
  }
}

async function computeVerifyCode(pairId: string, deviceId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${pairId}|${deviceId}`))
  );
  const val = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(val % 10_000).padStart(4, "0");
}

const MAX_RATE_LIMIT_ENTRIES = 2048;

function pruneCloudRateLimits(sql: SqlStorage, nowMs: number): void {
  sql.exec(
    "DELETE FROM pair_claim_rate_limits WHERE reset_at <= ? AND locked_until <= ?",
    nowMs,
    nowMs
  );
  const count =
    sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pair_claim_rate_limits").toArray()[0]
      ?.cnt ?? 0;
  if (count > MAX_RATE_LIMIT_ENTRIES) {
    sql.exec(
      `DELETE FROM pair_claim_rate_limits WHERE rate_key IN (
        SELECT rate_key FROM pair_claim_rate_limits ORDER BY reset_at ASC LIMIT ?
      )`,
      count - MAX_RATE_LIMIT_ENTRIES
    );
  }
}

function isCloudRateLimited(sql: SqlStorage, rateKey: string, nowMs: number): boolean {
  const row = sql
    .exec<{ attempts: number; reset_at: number; locked_until: number }>(
      "SELECT attempts, reset_at, locked_until FROM pair_claim_rate_limits WHERE rate_key = ?",
      rateKey
    )
    .toArray()[0];
  if (!row) return false;
  if (row.locked_until > nowMs) return true;
  if (row.reset_at <= nowMs) {
    sql.exec("DELETE FROM pair_claim_rate_limits WHERE rate_key = ?", rateKey);
  }
  return false;
}

function recordCloudRateLimitFailure(
  sql: SqlStorage,
  rateKey: string,
  nowMs: number
): { locked: boolean; attempts: number; statusCode: number; error: string } {
  const prev = sql
    .exec<{ attempts: number; reset_at: number; locked_until: number }>(
      "SELECT attempts, reset_at, locked_until FROM pair_claim_rate_limits WHERE rate_key = ?",
      rateKey
    )
    .toArray()[0];
  const attempts = (prev && prev.reset_at > nowMs ? prev.attempts : 0) + 1;
  const locked = attempts >= MAX_PAIR_ATTEMPTS;
  sql.exec(
    `INSERT INTO pair_claim_rate_limits (rate_key, attempts, reset_at, locked_until)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(rate_key) DO UPDATE SET
       attempts = excluded.attempts,
       reset_at = excluded.reset_at,
       locked_until = excluded.locked_until`,
    rateKey,
    attempts,
    nowMs + PAIR_TTL_MS,
    locked ? nowMs + PAIR_TTL_MS : 0
  );
  pruneCloudRateLimits(sql, nowMs);
  return {
    locked,
    attempts,
    statusCode: locked ? 429 : 401,
    error: locked ? "pair_locked" : "invalid_pair_code"
  };
}

function resetCloudRateLimit(sql: SqlStorage, rateKey: string): void {
  sql.exec("DELETE FROM pair_claim_rate_limits WHERE rate_key = ?", rateKey);
}

export function initPairingTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      platform TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      approval_secret TEXT,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS pairings (
      pair_id TEXT PRIMARY KEY,
      pair_code TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      created_by_device_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      claimed_device_id TEXT,
      claimed_name TEXT,
      claimed_role TEXT,
      claimed_platform TEXT,
      claimed_public_key TEXT,
      verify_code TEXT,
      claimed_at TEXT,
      pending_device_token TEXT,
      pending_approval_secret TEXT,
      claim_secret_hash TEXT
    );
    CREATE TABLE IF NOT EXISTS pair_claim_rate_limits (
      rate_key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      reset_at INTEGER NOT NULL,
      locked_until INTEGER NOT NULL
    );
  `);
  for (const alterSql of [
    "ALTER TABLE devices ADD COLUMN approval_secret TEXT",
    "ALTER TABLE pairings ADD COLUMN pending_approval_secret TEXT",
    "ALTER TABLE pairings ADD COLUMN claim_secret_hash TEXT"
  ]) {
    try {
      sql.exec(alterSql);
    } catch {
      // catch-ok: 旧版表补列幂等升级
    }
  }
}

export function cleanupExpiredPairings(sql: SqlStorage, nowMs = Date.now()): void {
  const rows = sql
    .exec<{ pair_id: string; status: string; expires_at: string; created_at: string }>(
      "SELECT pair_id, status, expires_at, created_at FROM pairings"
    )
    .toArray();
  for (const row of rows) {
    const exp = Date.parse(row.expires_at);
    if (
      (row.status === "open" || row.status === "pending_approval" || row.status === "approved") &&
      Number.isFinite(exp) &&
      nowMs > exp
    ) {
      sql.exec(
        "UPDATE pairings SET status = 'expired', pending_device_token = NULL, pending_approval_secret = NULL WHERE pair_id = ?",
        row.pair_id
      );
    }
    if (nowMs - Date.parse(row.created_at) > 24 * 3600_000) {
      sql.exec("DELETE FROM pairings WHERE pair_id = ?", row.pair_id);
    }
  }
}

export async function authorizeCloudCredential(
  sql: SqlStorage,
  masterToken: string,
  candidateToken: string
): Promise<{ ok: boolean; kind?: "master" | "device"; deviceId: string | null; device?: StoredDeviceRow }> {
  const clean = candidateToken.trim();
  if (!clean) return { ok: false, deviceId: null };
  if (masterToken && (await timingSafeEqualStr(clean, masterToken))) {
    return { ok: true, kind: "master", deviceId: null };
  }
  const candHash = await sha256Hex(clean);
  const rows = sql
    .exec<StoredDeviceRow>("SELECT * FROM devices WHERE revoked_at IS NULL")
    .toArray();
  for (const row of rows) {
    if (await timingSafeEqualStr(candHash, row.token_hash)) {
      sql.exec("UPDATE devices SET last_seen_at = ? WHERE device_id = ?", new Date().toISOString(), row.device_id);
      return { ok: true, kind: "device", deviceId: row.device_id, device: row };
    }
  }
  return { ok: false, deviceId: null };
}

export function createCloudPairTicket(
  sql: SqlStorage,
  params: { ttlMs?: unknown; createdByDeviceId?: string | null }
) {
  cleanupExpiredPairings(sql);
  const clampedTtl = Math.max(30_000, Math.min(600_000, Number(params.ttlMs) || PAIR_TTL_MS));
  const pairId = `pr_${randomBase64Url(9).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16) || Date.now().toString(36)}`;
  const activeCodes = new Set(
    sql
      .exec<{ pair_code: string }>("SELECT pair_code FROM pairings WHERE status = 'open'")
      .toArray()
      .map((r) => r.pair_code)
  );
  let pairCode = randomPairCode();
  for (let i = 0; i < 8 && activeCodes.has(pairCode); i += 1) {
    pairCode = randomPairCode();
  }
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + clampedTtl).toISOString();
  sql.exec(
    `INSERT INTO pairings (pair_id, pair_code, status, attempts, max_attempts, created_by_device_id, created_at, expires_at)
     VALUES (?, ?, 'open', 0, ?, ?, ?, ?)`,
    pairId,
    pairCode,
    MAX_PAIR_ATTEMPTS,
    params.createdByDeviceId ?? null,
    createdAt,
    expiresAt
  );
  return {
    pairId,
    pairCode,
    pairUrl: `#pair=${pairId}`,
    expiresAt,
    maxAttempts: MAX_PAIR_ATTEMPTS
  };
}

export async function claimCloudPairTicket(
  sql: SqlStorage,
  body: Record<string, unknown>,
  options: { clientIp?: string } = {}
) {
  cleanupExpiredPairings(sql);
  const normalized = normalizePairClaimInput(body);
  if (!normalized.ok) {
    return normalized;
  }
  const {
    deviceId: cleanDeviceId,
    deviceName,
    role,
    platform,
    publicKey,
    pairId: rawPairId,
    pairCode: rawCode
  } = normalized.value;

  // 检查发起方是否因高频猜码处于临时限流窗口（持久化至 DO SQLite，避免休眠/重启清空）
  const cleanIp = String(options.clientIp ?? "").trim() || "unknown";
  const rateKey = `${cleanIp}|${cleanDeviceId}`;
  const nowMs = Date.now();
  if (isCloudRateLimited(sql, rateKey, nowMs)) {
    return { ok: false, statusCode: 429, error: "pair_locked" };
  }

  let target: StoredPairingRow | null = null;
  if (rawPairId) {
    target =
      sql.exec<StoredPairingRow>("SELECT * FROM pairings WHERE pair_id = ?", rawPairId).toArray()[0] ??
      null;
    if (!target) {
      const failRes = recordCloudRateLimitFailure(sql, rateKey, nowMs);
      if (failRes.locked) {
        return { ok: false, statusCode: 429, error: "pair_locked" };
      }
      return { ok: false, statusCode: 404, error: "pair_not_found" };
    }
    if (target.status === "expired") return { ok: false, statusCode: 410, error: "pair_expired" };
    if (target.status === "locked") return { ok: false, statusCode: 429, error: "pair_locked" };
    if (target.status !== "open") return { ok: false, statusCode: 409, error: "pair_already_used" };
    if (rawCode && rawCode !== target.pair_code) {
      const nextAttempts = target.attempts + 1;
      const locked = nextAttempts >= target.max_attempts;
      sql.exec(
        "UPDATE pairings SET attempts = ?, status = ? WHERE pair_id = ?",
        nextAttempts,
        locked ? "locked" : "open",
        target.pair_id
      );
      return { ok: false, statusCode: locked ? 429 : 401, error: locked ? "pair_locked" : "invalid_pair_code" };
    }
  } else {
    if (!/^\d{6}$/.test(rawCode)) {
      return { ok: false, statusCode: 400, error: "pairCode must be 6 digits" };
    }
    const openRows = sql
      .exec<StoredPairingRow>("SELECT * FROM pairings WHERE status = 'open'")
      .toArray();
    target = openRows.find((r) => r.pair_code === rawCode) ?? null;
    if (!target) {
      // 仅在系统恰好只有 1 张 open 票据时递增其失败次数（防换 deviceId 暴力猜码）；
      // 存在多张并发 open 票据时绝不连坐锁死无关票据，仅对发起 IP+deviceId 执行独立限流锁定。
      if (openRows.length === 1) {
        const sole = openRows[0];
        const nextAttempts = sole.attempts + 1;
        const locked = nextAttempts >= sole.max_attempts;
        sql.exec(
          "UPDATE pairings SET attempts = ?, status = ? WHERE pair_id = ?",
          nextAttempts,
          locked ? "locked" : "open",
          sole.pair_id
        );
        return {
          ok: false,
          statusCode: locked ? 429 : 401,
          error: locked ? "pair_locked" : "invalid_pair_code"
        };
      }
      const failRes = recordCloudRateLimitFailure(sql, rateKey, nowMs);
      return {
        ok: false,
        statusCode: failRes.statusCode,
        error: failRes.error
      };
    }
  }

  resetCloudRateLimit(sql, rateKey);
  const verifyCode = await computeVerifyCode(target.pair_id, cleanDeviceId);
  const claimSecret = `eqcs_${randomBase64Url(24)}`;
  const claimSecretHash = await sha256Hex(claimSecret);
  const claimedAt = new Date().toISOString();
  sql.exec(
    `UPDATE pairings
     SET status = 'pending_approval',
         claimed_device_id = ?,
         claimed_name = ?,
         claimed_role = ?,
         claimed_platform = ?,
         claimed_public_key = ?,
         verify_code = ?,
         claimed_at = ?,
         claim_secret_hash = ?
     WHERE pair_id = ?`,
    cleanDeviceId,
    deviceName,
    role,
    platform,
    publicKey,
    verifyCode,
    claimedAt,
    claimSecretHash,
    target.pair_id
  );

  return {
    ok: true,
    pairId: target.pair_id,
    status: "pending_approval",
    verifyCode,
    claimSecret,
    expiresAt: target.expires_at,
    request: {
      pairId: target.pair_id,
      deviceId: cleanDeviceId,
      deviceName,
      role,
      verifyCode,
      platform,
      ...(publicKey ? { publicKey } : {}),
      createdAt: claimedAt,
      expiresAt: target.expires_at
    }
  };
}

export async function approveCloudPairTicket(sql: SqlStorage, pairId: string) {
  cleanupExpiredPairings(sql);
  const target =
    sql.exec<StoredPairingRow>("SELECT * FROM pairings WHERE pair_id = ?", pairId.trim()).toArray()[0] ??
    null;
  if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
  if (target.status === "expired") return { ok: false, statusCode: 410, error: "pair_expired" };
  if (target.status !== "pending_approval" || !target.claimed_device_id) {
    return { ok: false, statusCode: 409, error: "pair_not_pending" };
  }

  const deviceToken = `eqdv_${randomBase64Url(24)}`;
  const approvalSecret = canActAsPaNodeRole(target.claimed_role) ? `eqdv_${randomBase64Url(24)}` : null;
  const tokenHash = await sha256Hex(deviceToken);
  const nowIso = new Date().toISOString();
  const devName = target.claimed_name || target.claimed_device_id;
  const devRole = target.claimed_role || "client";
  const devPlatform = target.claimed_platform || "unknown";

  sql.exec(
    `INSERT INTO devices (device_id, name, role, platform, token_hash, approval_secret, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(device_id) DO UPDATE SET
       name = excluded.name,
       role = excluded.role,
       platform = excluded.platform,
       token_hash = excluded.token_hash,
       approval_secret = excluded.approval_secret,
       last_seen_at = excluded.last_seen_at,
       revoked_at = NULL`,
    target.claimed_device_id,
    devName,
    devRole,
    devPlatform,
    tokenHash,
    approvalSecret,
    nowIso,
    nowIso
  );

  sql.exec(
    "UPDATE pairings SET status = 'approved', pending_device_token = ?, pending_approval_secret = ? WHERE pair_id = ?",
    deviceToken,
    approvalSecret,
    target.pair_id
  );

  return {
    ok: true,
    pairId: target.pair_id,
    device: {
      deviceId: target.claimed_device_id,
      name: devName,
      role: devRole,
      platform: devPlatform,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      revokedAt: null
    }
  };
}

export function rejectCloudPairTicket(sql: SqlStorage, pairId: string) {
  cleanupExpiredPairings(sql);
  const target =
    sql.exec<StoredPairingRow>("SELECT * FROM pairings WHERE pair_id = ?", pairId.trim()).toArray()[0] ??
    null;
  if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
  if (target.status !== "pending_approval" && target.status !== "open") {
    return { ok: false, statusCode: 409, error: "pair_already_closed" };
  }
  sql.exec(
    "UPDATE pairings SET status = 'rejected', pending_device_token = NULL, pending_approval_secret = NULL WHERE pair_id = ?",
    target.pair_id
  );
  return { ok: true, pairId: target.pair_id, status: "rejected" };
}

export async function readAndConsumeCloudPairStatus(
  sql: SqlStorage,
  pairId: string,
  deviceId: string,
  claimSecret = ""
) {
  cleanupExpiredPairings(sql);
  const target =
    sql.exec<StoredPairingRow>("SELECT * FROM pairings WHERE pair_id = ?", pairId.trim()).toArray()[0] ??
    null;
  if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
  const cleanDeviceId = deviceId.trim();
  if (target.claimed_device_id && cleanDeviceId && target.claimed_device_id !== cleanDeviceId) {
    return { ok: false, statusCode: 403, error: "device_mismatch" };
  }
  const cleanSecret = claimSecret.trim();
  if (target.claim_secret_hash) {
    if (!cleanSecret) {
      return { ok: false, statusCode: 403, error: "claim_secret_required" };
    }
    const candidateHash = await sha256Hex(cleanSecret);
    if (!(await timingSafeEqualStr(candidateHash, target.claim_secret_hash))) {
      return { ok: false, statusCode: 403, error: "invalid_claim_secret" };
    }
  }
  if (target.status === "approved" && target.pending_device_token && target.claimed_device_id) {
    if (!cleanDeviceId || cleanDeviceId !== target.claimed_device_id) {
      return { ok: false, statusCode: 403, error: "device_id_required" };
    }
    const devRow = sql
      .exec<{ revoked_at?: string | null }>(
        "SELECT revoked_at FROM devices WHERE device_id = ?",
        target.claimed_device_id
      )
      .toArray()[0];
    if (devRow?.revoked_at) {
      sql.exec(
        "UPDATE pairings SET status = 'rejected', pending_device_token = NULL, pending_approval_secret = NULL WHERE pair_id = ?",
        target.pair_id
      );
      return { ok: false, statusCode: 403, error: "device_revoked" };
    }
    const token = target.pending_device_token;
    const approvalSecret = target.pending_approval_secret || null;
    sql.exec(
      "UPDATE pairings SET status = 'consumed', pending_device_token = NULL, pending_approval_secret = NULL WHERE pair_id = ?",
      target.pair_id
    );
    return {
      ok: true,
      pairId: target.pair_id,
      status: "approved",
      deviceId: target.claimed_device_id,
      role: target.claimed_role,
      deviceToken: token,
      ...(approvalSecret ? { approvalSecret } : {}),
      expiresAt: target.expires_at,
      relayCapabilities: [...PA_RELAY_CAPABILITIES]
    };
  }
  return {
    ok: true,
    pairId: target.pair_id,
    status: target.status,
    expiresAt: target.expires_at
  };
}

export function listCloudPendingPairs(sql: SqlStorage) {
  cleanupExpiredPairings(sql);
  return sql
    .exec<StoredPairingRow>("SELECT * FROM pairings WHERE status = 'pending_approval'")
    .toArray()
    .filter((r) => Boolean(r.claimed_device_id))
    .map((r) => ({
      pairId: r.pair_id,
      deviceId: r.claimed_device_id!,
      deviceName: r.claimed_name || r.claimed_device_id!,
      role: r.claimed_role || "client",
      verifyCode: r.verify_code || "0000",
      platform: r.claimed_platform || "unknown",
      ...(r.claimed_public_key ? { publicKey: r.claimed_public_key } : {}),
      createdAt: r.claimed_at || r.created_at,
      expiresAt: r.expires_at
    }));
}

export function listCloudDevices(sql: SqlStorage, isOnlineFn: (deviceId: string) => boolean) {
  return sql
    .exec<StoredDeviceRow>("SELECT * FROM devices ORDER BY created_at DESC")
    .toArray()
    .map((d) => ({
      deviceId: d.device_id,
      name: d.name,
      role: d.role,
      platform: d.platform,
      createdAt: d.created_at,
      lastSeenAt: d.last_seen_at,
      revokedAt: d.revoked_at,
      online: !d.revoked_at && isOnlineFn(d.device_id)
    }));
}

export function getCloudNodeApprovalSecret(sql: SqlStorage, nodeId: string, fallbackMaster: string): string {
  const cleanId = nodeId.trim();
  const rows = sql
    .exec<{ approval_secret?: string | null; revoked_at?: string | null }>(
      "SELECT approval_secret, revoked_at FROM devices WHERE device_id = ?",
      cleanId
    )
    .toArray();
  const hit = rows[0];
  if (hit && !hit.revoked_at && hit.approval_secret) return hit.approval_secret;
  return fallbackMaster;
}

export function revokeCloudDevice(sql: SqlStorage, deviceId: string) {
  const cleanId = deviceId.trim();
  const rows = sql.exec<StoredDeviceRow>("SELECT * FROM devices WHERE device_id = ?", cleanId).toArray();
  if (rows.length === 0) return { ok: false, statusCode: 404, error: "device_not_found" };
  const revokedAt = new Date().toISOString();
  sql.exec("UPDATE devices SET revoked_at = ? WHERE device_id = ?", revokedAt, cleanId);
  sql.exec(
    "UPDATE pairings SET status = 'rejected', pending_device_token = NULL, pending_approval_secret = NULL WHERE claimed_device_id = ? AND status IN ('approved', 'pending_approval')",
    cleanId
  );
  return { ok: true, deviceId: cleanId, revokedAt };
}
